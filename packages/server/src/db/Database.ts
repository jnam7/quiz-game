import fs from 'fs';
import path from 'path';
import { QuizItem, GameState, INITIAL_QUIZ_BANK, ADMIN_PASSWORD, DEFAULT_CHANNEL_PASSWORDS, normalizeChannel, ChannelId, CHANNELS } from '@quiz/shared';
import * as XLSX from 'xlsx';

export interface GameHistoryRecord {
  gameId: string;
  channel?: ChannelId;
  startedAt: string;
  endedAt: string;
  totalPlayers: number;
  winnerNickname: string;
  winnerScore: number;
  totalRounds: number;
  participants: Array<{
    token: string;
    nickname: string;
    isAlive: boolean;
    score: number;
    eliminatedRound?: number;
    eliminatedReason?: string;
  }>;
}

export class JsonDatabase {
  private dbPath: string;
  private quizzes: QuizItem[] = [];
  private history: GameHistoryRecord[] = [];
  private adminPassword?: string;
  private channelPasswords: Record<string, string> = {};

  constructor() {
    const dataDir = path.resolve(__dirname, '../../data');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    this.dbPath = path.join(dataDir, 'quiz_database.json');
    this.loadDatabase();
  }

  public getAdminPassword(): string {
    return this.getMasterPassword();
  }

  public getMasterPassword(): string {
    return this.adminPassword || process.env.ADMIN_PASSWORD || ADMIN_PASSWORD || 'admin123';
  }

  public getChannelPassword(channel: string): string {
    const ch = normalizeChannel(channel);
    const envKey = `${ch.toUpperCase()}_ADMIN_PASSWORD`;
    return process.env[envKey] || this.channelPasswords[ch] || DEFAULT_CHANNEL_PASSWORDS[ch] || '1111';
  }

  public setChannelPassword(channel: string, newPassword: string): boolean {
    const ch = normalizeChannel(channel);
    this.channelPasswords[ch] = newPassword;
    this.saveDatabase();
    return true;
  }

  public setAdminPassword(newPassword: string): boolean {
    this.adminPassword = newPassword;
    this.saveDatabase();
    return true;
  }

  private loadDatabase() {
    const defaultPw = process.env.ADMIN_PASSWORD || ADMIN_PASSWORD || 'admin123';
    if (fs.existsSync(this.dbPath)) {
      try {
        const raw = fs.readFileSync(this.dbPath, 'utf-8');
        const parsed = JSON.parse(raw);
        // 기존 문제가 구버전(1,000문항 미만 또는 구버전 번호 ID)인 경우 1,000개 큐레이션 문제로 전면 교체
        const rawQuizzes = Array.isArray(parsed) ? parsed : parsed.quizzes;
        const isOldBank = !rawQuizzes || rawQuizzes.length < 500 || typeof rawQuizzes[0]?.id === 'number';
        this.quizzes = isOldBank ? [...INITIAL_QUIZ_BANK] : rawQuizzes;
        this.history = (!Array.isArray(parsed) && parsed.history) ? parsed.history : [];
        this.adminPassword = (!Array.isArray(parsed) && parsed.adminPassword) || defaultPw;
        this.channelPasswords = (!Array.isArray(parsed) && parsed.channelPasswords) || {};
        // 제한시간이 비어있는 문제만 기본 15초로 보정 (관리자 커스텀 제한시간 보존)
        this.quizzes.forEach(q => { if (!q.timeLimit) q.timeLimit = 15; });

        this.saveDatabase();
        return;
      } catch (err) {
        console.error('[DB Load Error] Initializing with default bank:', err);
      }
    }
    // 최초 실행 시 기본 문제로 초기화
    this.quizzes = [...INITIAL_QUIZ_BANK];
    this.history = [];
    this.adminPassword = defaultPw;
    this.saveDatabase();
  }

  private saveDatabase() {
    try {
      const defaultPw = process.env.ADMIN_PASSWORD || ADMIN_PASSWORD || 'admin123';
      const data = {
        quizzes: this.quizzes,
        history: this.history,
        adminPassword: this.adminPassword || defaultPw,
        channelPasswords: this.channelPasswords,
        updatedAt: new Date().toISOString()
      };
      fs.writeFileSync(this.dbPath, JSON.stringify(data, null, 2), 'utf-8');
    } catch (err) {
      console.error('[DB Save Error]:', err);
    }
  }

  // --- 문제은행 CRUD ---
  public getQuizzes(onlyApproved: boolean = false): QuizItem[] {
    if (onlyApproved) {
      return this.quizzes.filter(q => q.isApproved);
    }
    return this.quizzes;
  }

  public getQuizById(id: string | number): QuizItem | undefined {
    return this.quizzes.find(q => String(q.id) === String(id));
  }

  public addQuiz(quiz: Omit<QuizItem, 'id'>): QuizItem {
    const nextId = 'q_custom_' + Date.now();
    const newQuiz: QuizItem = { ...quiz, id: nextId };
    this.quizzes.push(newQuiz);
    this.saveDatabase();
    return newQuiz;
  }

  public updateQuiz(updated: QuizItem): boolean {
    const idx = this.quizzes.findIndex(q => String(q.id) === String(updated.id));
    if (idx === -1) return false;
    this.quizzes[idx] = updated;
    this.saveDatabase();
    return true;
  }

  public deleteQuiz(id: string | number): boolean {
    const beforeCount = this.quizzes.length;
    this.quizzes = this.quizzes.filter(q => String(q.id) !== String(id));
    if (this.quizzes.length !== beforeCount) {
      this.saveDatabase();
      return true;
    }
    return false;
  }

  public toggleApprove(id: string | number): boolean {
    const quiz = this.quizzes.find(q => String(q.id) === String(id));
    if (!quiz) return false;
    quiz.isApproved = !quiz.isApproved;
    this.saveDatabase();
    return true;
  }

  // --- 게임 히스토리 및 엑셀 다운로드 ---
  public saveGameRecord(state: GameState) {
    const record: GameHistoryRecord = {
      gameId: state.gameId,
      channel: state.channel,
      startedAt: state.gameStartedAt ? new Date(state.gameStartedAt).toLocaleString('ko-KR') : '-',
      endedAt: state.gameEndedAt ? new Date(state.gameEndedAt).toLocaleString('ko-KR') : new Date().toLocaleString('ko-KR'),
      totalPlayers: state.players.length,
      winnerNickname: state.winner?.nickname || (state.isDraw ? '무승부' : '생존자 없음'),
      winnerScore: state.winner?.score || 0,
      totalRounds: state.currentRound,
      participants: state.players.map(p => ({
        token: p.token,
        nickname: p.nickname,
        isAlive: p.isAlive,
        score: p.score,
        eliminatedRound: p.eliminatedRound,
        eliminatedReason: p.eliminatedReason
      }))
    };

    this.history.unshift(record);
    this.saveDatabase();
  }

  public getHistory(): GameHistoryRecord[] {
    return this.history;
  }

  public generateExcelBuffer(gameId?: string, channel?: string): Buffer {
    const wb = XLSX.utils.book_new();
    const targetCh = channel ? normalizeChannel(channel) : undefined;
    const channelHistory = targetCh
      ? this.history.filter(h => h.channel === targetCh)
      : this.history;
    const effectiveHistory = channelHistory.length > 0 ? channelHistory : this.history;

    // 1. 게임 요약 시트
    const summaryData = effectiveHistory
      .filter(h => !gameId || h.gameId === gameId)
      .map(h => ({
        '게임 ID': h.gameId,
        '채널': h.channel ? h.channel.toUpperCase() : '-',
        '시작 일시': h.startedAt,
        '종료 일시': h.endedAt,
        '총 참가자 수': h.totalPlayers,
        '진행 라운드': h.totalRounds,
        '최종 우승자': h.winnerNickname,
        '우승자 점수': h.winnerScore
      }));

    const wsSummary = XLSX.utils.json_to_sheet(summaryData);
    XLSX.utils.book_append_sheet(wb, wsSummary, '게임 요약');

    // 2. 최근 게임 참가자 상세 시트
    const targetGame = gameId
      ? effectiveHistory.find(h => h.gameId === gameId)
      : effectiveHistory[0];
    if (targetGame) {
      const participantData = [...targetGame.participants]
        .sort((a, b) => b.score - a.score)
        .map((p, idx) => ({
          '순위': idx + 1,
          '닉네임': p.nickname,
          '최종 상태': p.isAlive ? '최종 생존 (우승)' : '탈락',
          '획득 점수': p.score,
          '탈락 라운드': p.eliminatedRound ? `${p.eliminatedRound}라운드` : '-',
          '탈락 사유': p.eliminatedReason === 'WRONG_ANSWER' ? '오답' :
                      p.eliminatedReason === 'TIMEOUT' ? '시간 초과(미응답)' :
                      p.eliminatedReason === 'ADMIN_KICK' ? '관리자 강퇴' : '-'
        }));

      const wsParticipants = XLSX.utils.json_to_sheet(participantData);
      XLSX.utils.book_append_sheet(wb, wsParticipants, '참가자 결과');
    }

    // 3. 문제은행 현황 시트
    const quizData = this.quizzes.map(q => ({
      'ID': q.id,
      '카테고리': q.category,
      '난이도': q.difficulty,
      '문제': q.question,
      '보기1': q.options[0],
      '보기2': q.options[1],
      '보기3': q.options[2],
      '보기4': q.options[3],
      '정답': `보기 ${q.answerIndex + 1} (${q.options[q.answerIndex]})`,
      '제한시간(초)': q.timeLimit,
      '승인여부': q.isApproved ? '승인' : '미승인',
      '해설': q.explanation
    }));
    const wsQuizzes = XLSX.utils.json_to_sheet(quizData);
    XLSX.utils.book_append_sheet(wb, wsQuizzes, '문제은행');

    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }
}

