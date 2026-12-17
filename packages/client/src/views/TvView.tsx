import React, { useState, useEffect, useRef } from 'react';
import { GameState, RoundInfo, RoundResult, Player, ChatMessage, calculateReadingDelay, ChannelId, CHANNEL_NAMES } from '@quiz/shared';
import { socket } from '../socket';
import { soundEngine } from '../utils/sound';
import confetti from 'canvas-confetti';
import QRCode from 'qrcode';

interface TvViewProps {
  gameState: GameState;
  channel?: ChannelId;
}

// 자연스러운 고품질 한국어 뉴럴 보이스 우선 탐색 함수
const getBestKoreanVoice = (): SpeechSynthesisVoice | null => {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
  const allVoices = window.speechSynthesis.getVoices();
  if (!allVoices || allVoices.length === 0) return null;

  // 1. 한국어 보이스 필터링 (ko-KR, ko_kr, ko)
  const koreanVoices = allVoices.filter(v => {
    const lang = (v.lang || '').toLowerCase();
    return lang === 'ko-kr' || lang === 'ko_kr' || lang.startsWith('ko');
  });

  if (koreanVoices.length === 0) return null;

  // 2. 우선순위 키워드 탐색: 'natural', 'online', 'google', 'neural', 'yuna', 'sunhi'
  const priorityKeywords = ['natural', 'online', 'google', 'neural', 'yuna', 'sunhi'];

  for (const keyword of priorityKeywords) {
    const matched = koreanVoices.find(v => (v.name || '').toLowerCase().includes(keyword));
    if (matched) return matched;
  }

  // 3. 없으면 기본 한국어 보이스 또는 첫 번째 한국어 보이스
  return koreanVoices.find(v => v.default) || koreanVoices[0];
};

export const TvView: React.FC<TvViewProps> = ({ gameState, channel }) => {
  const currentChannel = channel || gameState.channel || 'ch1';
  const chNum = currentChannel.replace('ch', '');
  const [isMobile, setIsMobile] = useState(() => (typeof window !== 'undefined' ? window.innerWidth <= 768 : false));

  useEffect(() => {
    const handleResize = () => {
      setIsMobile(window.innerWidth <= 768);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const [roundInfo, setRoundInfo] = useState<RoundInfo | undefined>(gameState.currentRoundInfo);
  const [roundResult, setRoundResult] = useState<RoundResult | undefined>(gameState.lastRoundResult);

  // gameState 동기화 (새로고침, 늦은 오픈, 일시정지 해제 시 최신 문제/타이머 즉시 복원)
  useEffect(() => {
    if (gameState.currentRoundInfo) {
      setRoundInfo(gameState.currentRoundInfo);
    }
    if (gameState.lastRoundResult) {
      setRoundResult(gameState.lastRoundResult);
    }
  }, [gameState.currentRoundInfo, gameState.lastRoundResult]);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [qrCodeUrl, setQrCodeUrl] = useState<string>('');
  const [joinUrlText, setJoinUrlText] = useState<string>('');
  const qrMode = gameState.settings.qrMode || 'EXTERNAL';
  const [serverInfo, setServerInfo] = useState<{ publicUrl?: string; localIp: string; clientPort: number } | null>(null);
  const [answeredCount, setAnsweredCount] = useState<number>(0);
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [ttsEnabled, setTtsEnabled] = useState(true); // TV Web Speech API (TTS) 낭독 활성화
  const [voicesLoaded, setVoicesLoaded] = useState(false); // 브라우저 비동기 음성 목록 로딩 완료 여부

  // 대기실 QR 코드 세션 식별 토큰 (실시간 갱신용)
  const [qrSession, setQrSession] = useState<string>(gameState.qrSessionToken || '');

  useEffect(() => {
    if (gameState.qrSessionToken) {
      setQrSession(gameState.qrSessionToken);
    }
  }, [gameState.qrSessionToken]);

  // 문제 풀이 BGM (/bgm.mp4) 오디오 제어
  const bgmAudioRef = useRef<HTMLAudioElement | null>(null);
  const [bgmVolume, setBgmVolume] = useState<number>(1.0); // 0.0 ~ 1.0 (기본 100% / 1.0)
  const [bgmMuted, setBgmMuted] = useState<boolean>(false);
  const [secondsRemaining, setSecondsRemaining] = useState<number>(10);
  const lastTickSecondRef = useRef<number | null>(null);
  // 라운드 종료 / BGM 정지 시 즉시 일시정지 및 클린업
  const stopBgm = () => {
    const audio = bgmAudioRef.current;
    if (audio) {
      audio.pause();
      try {
        audio.currentTime = 0;
      } catch {}
    }
  };

  // 문제 풀이 시작 시 BGM 정상 볼륨으로 즉시 재생
  const playBgm = () => {
    const audio = bgmAudioRef.current;
    if (!audio) return;

    try {
      audio.currentTime = 0;
    } catch {}

    const targetVolume = bgmMuted ? 0 : bgmVolume;
    audio.volume = targetVolume;
    audio.muted = bgmMuted;

    const playPromise = audio.play();
    if (playPromise !== undefined) {
      playPromise.catch((err) => {
        console.log('[BGM] 자동 재생 일시 대기 (브라우저 상호작용 필요 등):', err);
      });
    }
  };

  // 최초 사용자 클릭/터치/키 입력 시 1회만 오디오 정책 잠금 해제 (이후 클릭 시 BGM 초기화 방지)
  const audioUnlockedRef = useRef<boolean>(false);
  const statusRef = useRef(gameState.status);
  statusRef.current = gameState.status;

  useEffect(() => {
    if (audioUnlockedRef.current) return;
    const unlockAudio = () => {
      audioUnlockedRef.current = true;
      soundEngine.enable();
      setSoundEnabled(true);
      if (statusRef.current === 'IN_ROUND' && bgmAudioRef.current && bgmAudioRef.current.paused) {
        playBgm();
      }
      window.removeEventListener('click', unlockAudio);
      window.removeEventListener('keydown', unlockAudio);
      window.removeEventListener('touchstart', unlockAudio);
    };
    window.addEventListener('click', unlockAudio);
    window.addEventListener('keydown', unlockAudio);
    window.addEventListener('touchstart', unlockAudio);
    return () => {
      window.removeEventListener('click', unlockAudio);
      window.removeEventListener('keydown', unlockAudio);
      window.removeEventListener('touchstart', unlockAudio);
    };
  }, []);

  useEffect(() => {
    if (gameState.settings.bgmVolume !== undefined) {
      setBgmVolume(gameState.settings.bgmVolume);
    }
    if (gameState.settings.isMuted !== undefined) {
      setBgmMuted(gameState.settings.isMuted);
    } else if (gameState.settings.bgmEnabled !== undefined) {
      setBgmMuted(!gameState.settings.bgmEnabled);
    }
    if (gameState.settings.ttsEnabled !== undefined) {
      setTtsEnabled(gameState.settings.ttsEnabled);
      if (!gameState.settings.ttsEnabled && typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    }
    if (gameState.settings.tickVolume !== undefined) {
      soundEngine.setTickVolume(gameState.settings.tickVolume);
    }
  }, [
    gameState.settings.bgmVolume,
    gameState.settings.bgmEnabled,
    gameState.settings.isMuted,
    gameState.settings.ttsEnabled,
    gameState.settings.tickVolume
  ]);

  // 볼륨/음소거 변경 시 실시간 반영
  useEffect(() => {
    if (bgmAudioRef.current) {
      if (gameState.status === 'IN_ROUND' && secondsRemaining <= 3 && secondsRemaining > 0) {
        bgmAudioRef.current.volume = bgmMuted ? 0 : Math.min(bgmVolume * 0.25, 0.25);
      } else {
        bgmAudioRef.current.volume = bgmMuted ? 0 : bgmVolume;
      }
      bgmAudioRef.current.muted = bgmMuted;
    }
  }, [bgmVolume, bgmMuted, gameState.status, secondsRemaining]);

  // 문제 풀이 시작(보기가 열렸을 때) BGM 정상 볼륨으로 즉시 재생 / 라운드 종료 시 즉시 정지
  useEffect(() => {
    if (gameState.status === 'IN_ROUND') {
      playBgm();
    } else {
      stopBgm();
    }
    return () => {
      stopBgm();
    };
  }, [gameState.status]);

  // 실시간 채팅 및 리액션 피드
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const tvChatScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (tvChatScrollRef.current) {
      tvChatScrollRef.current.scrollTop = tvChatScrollRef.current.scrollHeight;
    }
  }, [chatMessages]);

  // 로컬 IP 또는 공인 터널 URL 가져와 QR코드 생성
  useEffect(() => {
    const updateQr = () => {
      fetch('/api/server-info')
        .then(res => res.json())
        .then(info => {
          setServerInfo(info);
          let targetUrl = '';
          if (qrMode === 'WIFI') {
            targetUrl = `http://${info.localIp}:${info.clientPort}`;
          } else {
            targetUrl = info.publicUrl || window.location.origin;
          }

          targetUrl += (targetUrl.includes('?') ? '&' : '?') + `ch=${chNum}`;
          if (qrSession) {
            targetUrl += `&session=${qrSession}`;
          }

          setJoinUrlText(targetUrl);
          QRCode.toDataURL(targetUrl, { width: 320, margin: 2, color: { dark: '#ffffff', light: '#00000000' } })
            .then(url => setQrCodeUrl(url))
            .catch(err => console.error(err));
        })
        .catch(() => {
          let fallbackUrl = window.location.origin;
          fallbackUrl += (fallbackUrl.includes('?') ? '&' : '?') + `ch=${chNum}`;
          if (qrSession) {
            fallbackUrl += `&session=${qrSession}`;
          }
          setJoinUrlText(fallbackUrl);
          QRCode.toDataURL(fallbackUrl, { width: 320, margin: 2, color: { dark: '#ffffff', light: '#00000000' } })
            .then(url => setQrCodeUrl(url));
        });
    };

    updateQr();
    const t1 = setTimeout(updateQr, 3000);
    const t2 = setTimeout(updateQr, 7000);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [qrMode, qrSession, chNum]);

  const qrParamsRef = useRef({ qrMode, chNum, qrSession });
  qrParamsRef.current = { qrMode, chNum, qrSession };

  // 소켓 이벤트
  useEffect(() => {
    const handleRoundStart = (info: RoundInfo) => {
      setRoundInfo(info);
      setRoundResult(undefined);
      setAnsweredCount(0);
    };

    const handleRoundEnd = (res: RoundResult) => {
      setRoundResult(res);
    };

    const handleAnswered = (data: { answerCount: number }) => {
      setAnsweredCount(data.answerCount);
    };

    const handleSound = (type: any) => {
      soundEngine.play(type);
    };

    const handleStarting = (sec: number) => {
      setCountdown(sec);
    };

    const handleWinner = (winner?: Player) => {
      if (winner) {
        confetti({
          particleCount: 150,
          spread: 100,
          origin: { y: 0.6 }
        });
      }
    };

    const handleChatMessage = (msg: ChatMessage) => {
      setChatMessages(prev => [...prev.slice(-49), msg]);
    };

    const handleChatHistory = (history: ChatMessage[]) => {
      setChatMessages(history.slice(-50));
    };

    const handleChatCleared = () => {
      setChatMessages([]);
    };

    const handleTunnelUpdated = (newPublicUrl: string) => {
      const { qrMode: curMode, chNum: curChNum, qrSession: curSession } = qrParamsRef.current;
      if (curMode === 'EXTERNAL' && newPublicUrl) {
        let targetUrl = newPublicUrl;
        targetUrl += (targetUrl.includes('?') ? '&' : '?') + `ch=${curChNum}`;
        if (curSession) {
          targetUrl += `&session=${curSession}`;
        }
        setJoinUrlText(targetUrl);
        QRCode.toDataURL(targetUrl, { width: 320, margin: 2, color: { dark: '#ffffff', light: '#00000000' } })
          .then(url => setQrCodeUrl(url))
          .catch(err => console.error(err));
      }
    };

    const handleForceLobby = () => {
      setRoundInfo(undefined);
      setRoundResult(undefined);
      setAnsweredCount(0);
      setCountdown(null);
    };

    const handleQrUpdated = (data: { sessionToken: string; timestamp: number }) => {
      console.log('[TV] 대기실 QR 갱신 이벤트 수신:', data.sessionToken);
      setQrSession(data.sessionToken);
    };

    socket.on('game:round_started', handleRoundStart);
    socket.on('game:round_ended', handleRoundEnd);
    socket.on('player:answered', handleAnswered);
    socket.on('game:play_sound', handleSound);
    socket.on('game:starting_countdown', handleStarting);
    socket.on('game:winner_announced', handleWinner);
    socket.on('chat:message', handleChatMessage);
    socket.on('chat:history', handleChatHistory);
    socket.on('chat:cleared', handleChatCleared);
    socket.on('server:tunnel_updated', handleTunnelUpdated);
    socket.on('game:qr_updated', handleQrUpdated);
    socket.on('game:force_lobby', handleForceLobby);

    return () => {
      socket.off('game:round_started', handleRoundStart);
      socket.off('game:round_ended', handleRoundEnd);
      socket.off('player:answered', handleAnswered);
      socket.off('game:play_sound', handleSound);
      socket.off('game:starting_countdown', handleStarting);
      socket.off('game:winner_announced', handleWinner);
      socket.off('chat:message', handleChatMessage);
      socket.off('chat:history', handleChatHistory);
      socket.off('chat:cleared', handleChatCleared);
      socket.off('server:tunnel_updated', handleTunnelUpdated);
      socket.off('game:qr_updated', handleQrUpdated);
      socket.off('game:force_lobby', handleForceLobby);
    };
  }, []);

  // 사운드 엔진 프리로드 및 초기화
  useEffect(() => {
    soundEngine.enable();
  }, []);

  // 대기실 복귀 시 이전 라운드/카운트다운 데이터 완전 초기화
  useEffect(() => {
    if (gameState.status === 'WAITING') {
      setRoundInfo(undefined);
      setRoundResult(undefined);
      setCountdown(null);
      setAnsweredCount(0);
    }
  }, [gameState.status]);

  // 브라우저 Web Speech API 음성(Voice) 목록 비동기 로딩 감지
  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;

    const handleVoicesChanged = () => {
      const voices = window.speechSynthesis.getVoices();
      if (voices && voices.length > 0) {
        setVoicesLoaded(true);
      }
    };

    handleVoicesChanged();
    window.speechSynthesis.onvoiceschanged = handleVoicesChanged;

    return () => {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.onvoiceschanged = null;
      }
    };
  }, []);

  // 1단계: Web Speech API (TTS) 한국어 문제 사전 낭독 및 글자 수 비례 동적 딜레이
  useEffect(() => {
    if (gameState.status === 'QUESTION_READING' && roundInfo) {
      const questionText = roundInfo.question || '';
      const readingDelay = roundInfo.readingDuration || calculateReadingDelay(questionText);
      const readingStartTime = Date.now();

      let hasOpened = false;
      let isCancelled = false;
      let delayTimer: ReturnType<typeof setTimeout> | null = null;
      const triggerOpenOptions = () => {
        if (hasOpened || isCancelled) return;
        hasOpened = true;
        socket.emit('round:open_options');
      };

      if (typeof window !== 'undefined' && 'speechSynthesis' in window && ttsEnabled) {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(questionText);
        utterance.lang = 'ko-KR';
        utterance.rate = 0.95; // 기계음처럼 너무 빠르지 않고 또박또박 전달되도록 약간 감속
        utterance.pitch = 1.05; // 약간 밝고 명료한 퀴즈쇼 진행 톤

        // 자연스러운 고품질 한국어 뉴럴 보이스 자동 탐색 및 할당
        const bestVoice = getBestKoreanVoice();
        if (bestVoice) {
          utterance.voice = bestVoice;
          console.log(`[TV TTS] 고품질 보이스 할당: ${bestVoice.name} (${bestVoice.lang})`);
        }

        // TTS 낭독 종료 시: 글자 수 비례 최소 낭독 시간(readingDelay)을 반드시 보장
        utterance.onend = () => {
          if (isCancelled) return;
          console.log('[TV TTS] 문제 음성 낭독 종료');
          const elapsed = Date.now() - readingStartTime;
          const waitRemaining = Math.max(0, readingDelay - elapsed);
          if (waitRemaining > 0) {
            console.log(`[TV TTS] 최소 낭독 대기 시간(${readingDelay}ms) 유지를 위해 ${waitRemaining}ms 추가 대기`);
            delayTimer = setTimeout(triggerOpenOptions, waitRemaining);
          } else {
            triggerOpenOptions();
          }
        };

        utterance.onerror = (e) => {
          if (isCancelled) return;
          console.error('[TV TTS Error]:', e);
          const elapsed = Date.now() - readingStartTime;
          const waitRemaining = Math.max(0, readingDelay - elapsed);
          delayTimer = setTimeout(triggerOpenOptions, waitRemaining);
        };

        window.speechSynthesis.speak(utterance);

        // 음성합성이 멈추거나 백그라운드 지연 발생 대비 안전 타이머 (동적 딜레이 + 1.2초)
        const fallbackTimer = setTimeout(() => {
          console.log(`[TV TTS Fallback] 안전 타이머(${readingDelay + 1200}ms) 도달 -> 보기 오픈 요청`);
          triggerOpenOptions();
        }, readingDelay + 1200);

        return () => {
          isCancelled = true;
          clearTimeout(fallbackTimer);
          if (delayTimer) clearTimeout(delayTimer);
          if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
            window.speechSynthesis.cancel();
          }
        };
      } else {
        // 음성 낭독이 꺼져 있거나 브라우저 미지원 시 글자 수 비례 동적 딜레이 후 자동 오픈
        const timer = setTimeout(() => {
          console.log(`[TV No-TTS] 글자 수 비례 동적 딜레이(${readingDelay}ms) 완료 -> 보기 오픈 요청`);
          triggerOpenOptions();
        }, readingDelay);
        return () => {
          isCancelled = true;
          clearTimeout(timer);
        };
      }
    } else {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    }
  }, [gameState.status, roundInfo?.quizId, ttsEnabled, voicesLoaded]);

  // 실시간 타이머 계산 및 종료 3초 전 BGM 자동 감쇄(Ducking) / 고출력 아날로그 초침 / 0초 타임오버 버저
  useEffect(() => {
    if (gameState.status === 'IN_ROUND' && roundInfo && roundInfo.serverEndTime) {
      const updateTimer = () => {
        const remaining = Math.max(0, Math.ceil((roundInfo.serverEndTime - Date.now()) / 1000));
        setSecondsRemaining(remaining);

        // 1. 3초 전 BGM 자동 볼륨 감쇄 (Audio Ducking: 25% 수준으로 즉시 감쇄)
        if (remaining <= 3 && remaining > 0) {
          if (bgmAudioRef.current && !bgmMuted) {
            bgmAudioRef.current.volume = Math.min(bgmVolume * 0.25, 0.25);
          }
        } else if (remaining > 3) {
          if (bgmAudioRef.current && !bgmMuted) {
            bgmAudioRef.current.volume = bgmVolume;
          }
        }

        // 2. 3, 2, 1초 고출력 아날로그 시계 초침(Tick-Tock) 및 0초 타임오버 마감 경고음
        if (lastTickSecondRef.current !== remaining) {
          lastTickSecondRef.current = remaining;
          if (remaining <= 3 && remaining > 0) {
            soundEngine.play('COUNTDOWN_URGENT');
          } else if (remaining === 0) {
            stopBgm();
            soundEngine.play('TIMEOUT');
          }
        }
      };

      updateTimer();
      const interval = setInterval(updateTimer, 50); // 50ms 주기로 초 단위 전환을 오차 없이 감지하여 정확한 1초 간격 동기화
      return () => clearInterval(interval);
    } else {
      lastTickSecondRef.current = null;
    }
  }, [gameState.status, roundInfo, bgmVolume, bgmMuted]);

  const toggleSound = () => {
    soundEngine.enable();
    setSoundEnabled(true);
    if (gameState.status === 'IN_ROUND') {
      playBgm();
    }
  };

  const handleResetToLobby = () => {
    socket.emit('game:request_reset');
  };

  const survivors = gameState.survivors;
  const isUrgent = gameState.status === 'IN_ROUND' && secondsRemaining <= 3 && secondsRemaining > 0;

  const renderBottomStatus = (showTicker: boolean) => (
    <div
      style={{
        marginTop: 'auto',
        background: 'rgba(15, 23, 42, 0.95)',
        border: '1px solid #334155',
        borderRadius: '16px',
        padding: isMobile ? '8px 12px' : '10px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        flexShrink: 0
      }}
    >
      <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', justifyContent: 'space-between', alignItems: isMobile ? 'flex-start' : 'center', gap: '6px' }}>
        <div style={{ fontSize: isMobile ? '0.78rem' : '0.85rem', fontWeight: 800, color: '#94a3b8' }}>
          📊 도전자 현황 (생존: <span style={{ color: '#4ade80' }}>{survivors.length}명</span> / 탈락: <span style={{ color: '#f87171' }}>{gameState.players.length - survivors.length}명</span>)
        </div>

        {/* 실시간 채팅 최신 티커 (모바일에서 노출) */}
        {showTicker && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', maxWidth: isMobile ? '100%' : '400px', overflow: 'hidden' }}>
            <span style={{ fontSize: '0.8rem', color: '#818cf8', fontWeight: 700 }}>💬 실시간 톡:</span>
            {chatMessages.length > 0 ? (
              <span style={{ fontSize: '0.82rem', color: '#f1f5f9', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                <strong style={{ color: chatMessages[chatMessages.length - 1].isAlive ? '#4ade80' : '#f87171' }}>
                  {chatMessages[chatMessages.length - 1].nickname}:
                </strong>{' '}
                {chatMessages[chatMessages.length - 1].message}
              </span>
            ) : (
              <span style={{ fontSize: '0.8rem', color: '#64748b' }}>응원 톡을 남겨보세요!</span>
            )}
          </div>
        )}
      </div>

      {/* 참가자 100인 생존/탈락 타일 리스트 (멀리서도 식별 가능) */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '6px',
          maxHeight: isMobile ? '50px' : '65px',
          overflowY: 'auto'
        }}
      >
        {gameState.players.map(p => (
          <span
            key={p.token}
            style={{
              padding: '3px 8px',
              borderRadius: '6px',
              fontSize: '0.75rem',
              fontWeight: 700,
              background: p.isAlive ? 'rgba(34, 197, 94, 0.2)' : 'rgba(239, 68, 68, 0.1)',
              border: p.isAlive ? '1px solid #22c55e' : '1px solid rgba(239, 68, 68, 0.3)',
              color: p.isAlive ? '#86efac' : '#94a3b8',
              textDecoration: p.isAlive ? 'none' : 'line-through'
            }}
          >
            {p.isAlive ? `● ${p.nickname}` : `✕ ${p.nickname}`}
          </span>
        ))}
      </div>
    </div>
  );

  const renderTvChatPanel = () => (
    <div
      style={{
        height: '100%',
        background: 'rgba(15, 23, 42, 0.95)',
        border: '1px solid #334155',
        borderRadius: '16px',
        padding: '16px',
        display: 'flex',
        flexDirection: 'column',
        boxShadow: '0 8px 32px rgba(0, 0, 0, 0.5)',
        boxSizing: 'border-box'
      }}
    >
      {/* 채팅 헤더 */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          paddingBottom: '12px',
          borderBottom: '1px solid #334155',
          marginBottom: '12px',
          flexShrink: 0
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{ fontSize: '1.05rem', fontWeight: 800, color: '#f8fafc' }}>
            💬 실시간 응원톡
          </span>
          <span style={{ fontSize: '0.85rem', color: '#94a3b8' }}>
            ({chatMessages.length})
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: '#22c55e', display: 'inline-block' }} />
          <span style={{ fontSize: '0.75rem', color: '#4ade80', fontWeight: 700 }}>LIVE</span>
        </div>
      </div>

      {/* 메시지 리스트 (Auto Scroll) */}
      <div
        ref={tvChatScrollRef}
        style={{
          flex: 1,
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
          paddingRight: '4px',
          marginBottom: '12px'
        }}
      >
        {chatMessages.length === 0 ? (
          <div style={{ color: '#64748b', textAlign: 'center', margin: 'auto 0', fontSize: '0.9rem' }}>
            스마트폰으로 첫 응원 메시지를 남겨보세요!
          </div>
        ) : (
          chatMessages.map((c) => (
            <div
              key={c.id}
              style={{
                background: 'rgba(30, 41, 59, 0.7)',
                border: '1px solid rgba(51, 65, 85, 0.8)',
                borderRadius: '10px',
                padding: '8px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: '3px'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span style={{
                    fontSize: '0.85rem',
                    color: c.isAlive ? '#4ade80' : '#f87171',
                    fontWeight: 800
                  }}>
                    [{c.nickname}]
                  </span>
                  <span style={{
                    fontSize: '0.65rem',
                    padding: '1px 5px',
                    borderRadius: '4px',
                    background: c.isAlive ? 'rgba(34, 197, 94, 0.2)' : 'rgba(239, 68, 68, 0.2)',
                    color: c.isAlive ? '#86efac' : '#fca5a5',
                    fontWeight: 700
                  }}>
                    {c.isAlive ? '생존' : '탈락'}
                  </span>
                </div>
                {c.timestamp && (
                  <span style={{ fontSize: '0.7rem', color: '#64748b' }}>
                    {new Date(c.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                )}
              </div>
              <div style={{ color: '#f8fafc', fontSize: '0.95rem', lineHeight: 1.35, wordBreak: 'break-word' }}>
                {c.message}
              </div>
            </div>
          ))
        )}
      </div>

      {/* 하단 안내 문구 */}
      <div style={{
        background: 'rgba(30, 41, 59, 0.5)',
        border: '1px solid #334155',
        borderRadius: '8px',
        padding: '8px 10px',
        textAlign: 'center',
        fontSize: '0.78rem',
        color: '#94a3b8',
        flexShrink: 0
      }}>
        📱 참가자 스마트폰 화면에서 실시간 톡을 전송할 수 있습니다.
      </div>
    </div>
  );

  return (
    <div
      style={{
        width: '100vw',
        minHeight: '100dvh',
        height: isMobile ? 'auto' : '100vh',
        background: isUrgent
          ? 'radial-gradient(circle at 50% 50%, #5c0b0b 0%, #020617 100%)'
          : 'radial-gradient(circle at 50% 30%, #1e1b4b 0%, #030712 100%)',
        border: isUrgent ? '4px solid #ef4444' : '4px solid transparent',
        animation: isUrgent ? 'redWarningBorder 0.8s infinite' : 'none',
        color: '#f8fafc',
        display: 'flex',
        flexDirection: 'column',
        padding: isMobile ? '12px 14px' : '24px 40px',
        overflowY: isMobile ? 'auto' : 'hidden',
        overflowX: 'hidden',
        boxSizing: 'border-box',
        transition: 'background 0.3s ease, border-color 0.3s ease'
      }}
    >
      {/* 1. 상단 바: 스테이지 정보 / 생존자 수 / 음향 토글 / 실시간 채팅 티커 */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: isMobile ? 'flex-start' : 'center', flexDirection: isMobile ? 'column' : 'row', gap: '12px', marginBottom: '16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? '10px' : '16px', flexWrap: 'wrap' }}>
          <div
            style={{
              background: 'linear-gradient(135deg, #3b82f6, #1d4ed8)',
              padding: isMobile ? '6px 14px' : '8px 18px',
              borderRadius: '9999px',
              fontSize: isMobile ? '1rem' : '1.25rem',
              fontWeight: 900,
              boxShadow: '0 0 20px rgba(59, 130, 246, 0.5)'
            }}
          >
            {CHANNEL_NAMES[currentChannel]}
          </div>
          <div
            style={{
              background: 'linear-gradient(135deg, #6366f1, #a855f7)',
              padding: isMobile ? '6px 14px' : '8px 22px',
              borderRadius: '9999px',
              fontSize: isMobile ? '1rem' : '1.3rem',
              fontWeight: 900,
              boxShadow: '0 0 25px rgba(168, 85, 247, 0.5)'
            }}
          >
            {roundInfo?.stageName || '서바이벌 퀴즈쇼'}
          </div>
          <div style={{ fontSize: isMobile ? '0.95rem' : '1.1rem', color: '#94a3b8' }}>
            {roundInfo?.category && `[카테고리: ${roundInfo.category}]`}
          </div>
        </div>

        {/* 생존자 & 탈락자 스탯 보드 */}
        <div style={{ display: 'flex', gap: isMobile ? '14px' : '24px', alignItems: 'center', width: isMobile ? '100%' : 'auto', justifyContent: isMobile ? 'space-between' : 'flex-end', flexWrap: 'wrap' }}>
          <div style={{ textAlign: 'center' }}>
            <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>생존자</div>
            <div style={{ fontSize: isMobile ? '1.6rem' : '2.2rem', fontWeight: 900, color: '#4ade80', textShadow: '0 0 15px rgba(74, 222, 128, 0.6)' }}>
              {survivors.length} <span style={{ fontSize: '0.9rem' }}>명</span>
            </div>
          </div>
          <div style={{ textAlign: 'center' }}>
            <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>누적 탈락자</div>
            <div style={{ fontSize: isMobile ? '1.6rem' : '2.2rem', fontWeight: 900, color: '#f87171' }}>
              {gameState.players.length - survivors.length} <span style={{ fontSize: '0.9rem' }}>명</span>
            </div>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            {/* 문제 풀이 BGM 오디오 엘리먼트 (/bgm.mp4) - 관리자 페이지에서 실시간 원격 제어 */}
            <audio ref={bgmAudioRef} src="/bgm.mp4" loop preload="auto" />

            <button
              onClick={() => window.open(`/admin?ch=${chNum}`, '_blank')}
              style={{
                padding: '6px 12px',
                background: '#1e293b',
                border: '1px solid #475569',
                color: '#c7d2fe',
                borderRadius: '8px',
                fontSize: '0.8rem',
                cursor: 'pointer'
              }}
              title="관리자 페이지를 새창으로 엽니다"
            >
              🛠️ 관리자
            </button>
          </div>
        </div>
      </div>

      {/* 2. 메인 바디 영역: 데스크톱/태블릿은 3분할(좌측 2/3 메인 + 우측 1/3 채팅사이드바), 모바일은 세로 스택 */}
      <div
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: isMobile ? 'column' : 'row',
          gap: isMobile ? '12px' : '20px',
          minHeight: 0,
          overflow: isMobile ? 'visible' : 'hidden'
        }}
      >
        {/* 좌측 메인 영역 (2/3 비율, col-span-2) */}
        <div
          style={{
            flex: isMobile ? 'none' : '2 1 0%',
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: '12px',
            height: '100%',
            overflowY: isMobile ? 'visible' : 'auto'
          }}
        >
          {/* 게임 상태별 메인 스테이지 */}
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
            {/* 2. 대기실 상태: 초대형 QR코드 및 도전자 현황 */}
            {gameState.status === 'WAITING' && (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: isMobile ? '10px 0' : '0' }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
            <span style={{
              background: 'linear-gradient(135deg, #3b82f6, #1d4ed8)',
              color: '#ffffff',
              fontSize: isMobile ? '1.1rem' : '1.5rem',
              fontWeight: 900,
              padding: '4px 16px',
              borderRadius: '12px',
              boxShadow: '0 0 20px rgba(59, 130, 246, 0.5)'
            }}>
              {CHANNEL_NAMES[currentChannel]}
            </span>
            <h1 style={{ fontSize: isMobile ? '1.6rem' : '3.2rem', fontWeight: 900, color: '#818cf8', margin: 0, textShadow: '0 0 30px rgba(129, 140, 248, 0.6)', wordBreak: 'keep-all' }}>
              🔥 서바이벌 퀴즈쇼 대기실 🔥
            </h1>
          </div>
          <p style={{ fontSize: isMobile ? '0.95rem' : '1.4rem', color: '#cbd5e1', marginBottom: isMobile ? '14px' : '20px', textAlign: 'center', wordBreak: 'keep-all' }}>
            스마트폰 카메라로 아래 QR코드를 스캔하여 지금 즉시 접속하세요!
          </p>

          {/* 접속 모드 안내 뱃지 (관리자 설정과 실시간 연동) */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: isMobile ? '16px' : '20px' }}>
            <div
              style={{
                padding: isMobile ? '8px 16px' : '10px 24px',
                background: qrMode === 'WIFI' ? 'rgba(34, 197, 94, 0.2)' : 'rgba(79, 70, 229, 0.25)',
                color: qrMode === 'WIFI' ? '#4ade80' : '#a5b4fc',
                border: qrMode === 'WIFI' ? '2px solid #22c55e' : '2px solid #818cf8',
                fontSize: isMobile ? '0.9rem' : '1.15rem',
                fontWeight: 800,
                borderRadius: '9999px',
                boxShadow: qrMode === 'WIFI' ? '0 0 20px rgba(34, 197, 94, 0.4)' : '0 0 20px rgba(99, 102, 241, 0.4)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                animation: 'pulse 1.5s infinite'
              }}
            >
              <span>{qrMode === 'WIFI' ? '📶' : '🌐'}</span>
              <span>{qrMode === 'WIFI' ? '사내 Wi-Fi 접속 모드 (초고속 사내망)' : 'LTE / 5G 외부 접속 모드 (모든 네트워크)'}</span>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', gap: isMobile ? '20px' : '50px', alignItems: 'center', width: isMobile ? '100%' : 'auto' }}>
            {qrCodeUrl && (
              <div style={{ textAlign: 'center' }}>
                <div
                  style={{
                    background: 'rgba(255, 255, 255, 0.05)',
                    padding: isMobile ? '12px' : '16px',
                    borderRadius: '20px',
                    border: '2px solid #6366f1',
                    boxShadow: '0 0 40px rgba(99, 102, 241, 0.5)',
                    marginBottom: '8px',
                    display: 'inline-block'
                  }}
                >
                  <img
                    key={qrCodeUrl}
                    src={qrCodeUrl}
                    alt="QR Code"
                    style={{
                      width: isMobile ? '180px' : '250px',
                      height: isMobile ? '180px' : '250px',
                      display: 'block',
                      animation: 'optionsReveal 0.4s ease-out'
                    }}
                  />
                </div>
                {joinUrlText && (
                  <div style={{ fontSize: isMobile ? '0.82rem' : '0.95rem', color: '#38bdf8', fontWeight: 'bold', wordBreak: 'break-all', maxWidth: isMobile ? '240px' : '300px', margin: '0 auto' }}>
                    {qrMode === 'WIFI' ? '📶 ' : '🌐 '}{joinUrlText}
                  </div>
                )}
              </div>
            )}

            <div style={{ minWidth: isMobile ? '100%' : '340px', textAlign: isMobile ? 'center' : 'left' }}>
              <div style={{ fontSize: isMobile ? '1.1rem' : '1.3rem', marginBottom: '8px' }}>
                현재 입장 인원: <strong style={{ color: '#38bdf8', fontSize: isMobile ? '1.5rem' : '1.8rem' }}>{gameState.players.length}</strong> / {gameState.settings.maxPlayers || 300}명
              </div>
              <div style={{ height: '10px', background: '#334155', borderRadius: '5px', overflow: 'hidden', marginBottom: '16px' }}>
                <div
                  style={{
                    height: '100%',
                    width: `${Math.min((gameState.players.length / (gameState.settings.maxPlayers || 300)) * 100, 100)}%`,
                    background: 'linear-gradient(90deg, #6366f1, #ec4899)'
                  }}
                />
              </div>
              <p style={{ color: '#94a3b8', fontSize: isMobile ? '0.9rem' : '1.05rem', lineHeight: 1.5 }}>
                관리자가 게임을 시작하면<br />자동으로 1라운드가 출제됩니다.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* 3. 게임 시작 3, 2, 1 카운트다운 */}
      {countdown !== null && gameState.status === 'STARTING' && (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ fontSize: isMobile ? '1.6rem' : '2.5rem', color: '#818cf8', marginBottom: '12px' }}>
            게임 시작까지
          </div>
          <div
            style={{
              fontSize: isMobile ? '7rem' : '12rem',
              fontWeight: 900,
              color: '#f43f5e',
              textShadow: '0 0 60px rgba(244, 63, 94, 0.8)',
              animation: 'pulse 1s infinite'
            }}
          >
            {countdown}
          </div>
        </div>
      )}

      {/* 3-1. 관리자 일시정지 상태 */}
      {gameState.status === 'PAUSED' && (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: '20px' }}>
          <div style={{ fontSize: isMobile ? '4rem' : '6rem', marginBottom: '12px' }}>⏸️</div>
          <h2 style={{ fontSize: isMobile ? '1.8rem' : '3rem', fontWeight: 900, color: '#fbbf24', marginBottom: '10px' }}>
            게임 일시 정지 중
          </h2>
          <p style={{ fontSize: isMobile ? '1rem' : '1.4rem', color: '#cbd5e1' }}>
            관리자가 게임을 재개할 때까지 잠시 기다려주세요.
          </p>
        </div>
      )}

      {/* 4. 라운드 진행 중 (문제 낭독, 타이머 카운트다운, 4개 보기) */}
      {(gameState.status === 'QUESTION_READING' || gameState.status === 'IN_ROUND' || gameState.status === 'ROUND_RESULT') && (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
          {/* 좌측 2/3 메인 영역 내부 상단: 타이머 및 낭독 중 상태 전용 헤더 바 (채팅 사이드바와 완전 분리) */}
          <div
            style={{
              display: 'flex',
              flexDirection: isMobile ? 'column' : 'row',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '14px',
              padding: isMobile ? '8px 12px' : '10px 20px',
              background: 'rgba(15, 23, 42, 0.75)',
              border: isUrgent ? '2px solid #ef4444' : gameState.status === 'QUESTION_READING' ? '1.5px solid rgba(251, 191, 36, 0.6)' : '1px solid #334155',
              borderRadius: '16px',
              boxShadow: isUrgent ? '0 0 30px rgba(239, 68, 68, 0.4)' : '0 4px 16px rgba(0, 0, 0, 0.3)',
              boxSizing: 'border-box',
              gap: '12px',
              width: '100%'
            }}
          >
            {/* 좌측: 실시간 답변 제출 현황 */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <div style={{ fontSize: isMobile ? '0.9rem' : '1.15rem', color: '#94a3b8', fontWeight: 700 }}>
                {gameState.status === 'QUESTION_READING' ? (
                  <span style={{ color: '#facc15', fontWeight: 800, display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <span>🎙️</span>
                    <span>문제 사전 낭독 진행 중</span>
                  </span>
                ) : (
                  <>
                    📊 실시간 답변 제출:{' '}
                    <strong style={{ color: '#38bdf8', fontSize: isMobile ? '1.15rem' : '1.35rem' }}>
                      {answeredCount}
                    </strong>{' '}
                    / {survivors.length}명
                  </>
                )}
              </div>
            </div>

            {/* 우측/중앙: 타이머 또는 낭독 중 상태 뱃지 (채팅 사이드바와 겹치지 않는 독립 컨테이너) */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              {gameState.status === 'QUESTION_READING' && (
                <div
                  style={{
                    background: 'rgba(251, 191, 36, 0.2)',
                    border: '1.5px solid #fbbf24',
                    borderRadius: '9999px',
                    padding: isMobile ? '6px 14px' : '8px 24px',
                    fontSize: isMobile ? '1rem' : '1.35rem',
                    fontWeight: 900,
                    color: '#fbbf24',
                    textShadow: '0 0 15px rgba(251, 191, 36, 0.6)',
                    animation: 'pulse 1.2s infinite',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '8px'
                  }}
                >
                  <span>🎙️</span>
                  <span>문제 사전 낭독 중 (보기 준비)</span>
                </div>
              )}

              {gameState.status === 'IN_ROUND' && (
                <div
                  style={{
                    background: isUrgent ? 'rgba(239, 68, 68, 0.25)' : 'rgba(30, 41, 59, 0.95)',
                    border: isUrgent ? '2px solid #ef4444' : '2px solid #38bdf8',
                    borderRadius: '9999px',
                    padding: isMobile ? '4px 14px' : '6px 24px',
                    fontSize: isMobile ? '1.6rem' : '2.6rem',
                    fontWeight: 900,
                    color: isUrgent ? '#ef4444' : '#38bdf8',
                    textShadow: isUrgent ? '0 0 25px #ef4444, 0 0 50px #ef4444' : '0 0 20px rgba(56, 189, 248, 0.8)',
                    animation: isUrgent ? 'heartbeat 0.6s infinite' : 'none',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '10px'
                  }}
                >
                  {isUrgent ? (
                    <span style={{ display: 'inline-block', animation: 'shake 0.3s infinite' }}>⏰</span>
                  ) : (
                    <span>⏳</span>
                  )}
                  <span>{secondsRemaining}초</span>
                </div>
              )}
            </div>
          </div>

          {/* 메인 문제 박스 */}
          <div
            style={{
              background: 'rgba(30, 41, 59, 0.85)',
              borderRadius: '16px',
              padding: isMobile ? '16px 14px' : '30px 40px',
              border: isUrgent ? '2px solid #ef4444' : gameState.status === 'QUESTION_READING' ? '2px solid #facc15' : '2px solid rgba(255, 255, 255, 0.15)',
              boxShadow: isUrgent ? '0 0 50px rgba(239, 68, 68, 0.6)' : gameState.status === 'QUESTION_READING' ? '0 0 30px rgba(250, 204, 21, 0.3)' : '0 20px 50px rgba(0, 0, 0, 0.5)',
              textAlign: 'center',
              marginBottom: '14px',
              transition: 'all 0.3s ease'
            }}
          >
            <h2 style={{ fontSize: isMobile ? '1.25rem' : '2.4rem', fontWeight: 800, lineHeight: 1.4, color: '#ffffff', wordBreak: 'keep-all' }}>
              {roundInfo?.question}
            </h2>
          </div>

          {/* 4지선다 보기 그리드 (문제 낭독 시 블러 처리 / 마감 3초 전 대형 시계 연출) */}
          <div style={{ position: 'relative', marginBottom: '14px' }}>
            {/* 4번 폴더 기반: 마감 3초 전 화면 중앙 초대형 시계 카운트다운 연출 */}
            {gameState.status === 'IN_ROUND' && isUrgent && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  zIndex: 30,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: 'rgba(2, 6, 23, 0.88)',
                  backdropFilter: 'blur(8px)',
                  borderRadius: '16px',
                  border: '3px solid #ef4444',
                  boxShadow: '0 0 60px rgba(239, 68, 68, 0.7), inset 0 0 40px rgba(239, 68, 68, 0.3)',
                  animation: 'clockGlowPulse 0.8s infinite',
                  padding: isMobile ? '16px' : '24px',
                  pointerEvents: 'none'
                }}
              >
                <div style={{
                  fontSize: isMobile ? '1.05rem' : '1.5rem',
                  fontWeight: 900,
                  color: '#fca5a5',
                  letterSpacing: '0.15em',
                  marginBottom: isMobile ? '10px' : '16px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  animation: 'pulse 0.8s infinite'
                }}>
                  <span>⚠️</span>
                  <span>제한시간 마감 3초 전! 즉시 선택하세요!</span>
                  <span>⚠️</span>
                </div>

                {/* 대형 아날로그 시계 링 & 다이얼 */}
                <div style={{ position: 'relative', width: isMobile ? '180px' : '260px', height: isMobile ? '180px' : '260px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <svg width={isMobile ? 180 : 260} height={isMobile ? 180 : 260} className="countdown-ring" style={{ position: 'absolute', inset: 0 }}>
                    {/* 시계 다이얼 외곽 배경 원 */}
                    <circle
                      cx={isMobile ? 90 : 130}
                      cy={isMobile ? 90 : 130}
                      r={isMobile ? 75 : 110}
                      fill="rgba(15, 23, 42, 0.95)"
                      stroke="rgba(255, 255, 255, 0.15)"
                      strokeWidth={isMobile ? 10 : 14}
                    />
                    {/* 3초 게이지 프로그레스 링 */}
                    <circle
                      cx={isMobile ? 90 : 130}
                      cy={isMobile ? 90 : 130}
                      r={isMobile ? 75 : 110}
                      fill="none"
                      stroke="#ef4444"
                      strokeWidth={isMobile ? 10 : 14}
                      strokeLinecap="round"
                      strokeDasharray={2 * Math.PI * (isMobile ? 75 : 110)}
                      strokeDashoffset={(2 * Math.PI * (isMobile ? 75 : 110)) * (1 - secondsRemaining / 3)}
                      style={{
                        filter: 'drop-shadow(0 0 16px #ef4444)',
                        transition: 'stroke-dashoffset 0.8s ease'
                      }}
                    />
                  </svg>

                  {/* 12개의 시계 눈금 마커 (아날로그 시계 페이스) */}
                  {[0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330].map((deg) => (
                    <div
                      key={deg}
                      style={{
                        position: 'absolute',
                        width: deg % 90 === 0 ? '4px' : '2px',
                        height: deg % 90 === 0 ? (isMobile ? '10px' : '14px') : (isMobile ? '6px' : '8px'),
                        background: deg % 90 === 0 ? '#ef4444' : 'rgba(255, 255, 255, 0.4)',
                        transform: `rotate(${deg}deg) translateY(-${isMobile ? 64 : 96}px)`,
                        transformOrigin: 'center center'
                      }}
                    />
                  ))}

                  {/* 중앙 초대형 카운트다운 숫자 (3, 2, 1) */}
                  <div
                    key={secondsRemaining}
                    style={{
                      fontSize: isMobile ? '4.8rem' : '7.5rem',
                      fontWeight: 900,
                      color: '#ffffff',
                      textShadow: '0 0 35px #ef4444, 0 0 70px rgba(239, 68, 68, 0.8)',
                      animation: 'clockTickBounce 0.5s ease-out',
                      zIndex: 10,
                      lineHeight: 1,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontFamily: 'monospace, -apple-system, sans-serif'
                    }}
                  >
                    {secondsRemaining}
                  </div>
                </div>

                <div style={{
                  marginTop: isMobile ? '12px' : '16px',
                  fontSize: isMobile ? '1.1rem' : '1.5rem',
                  fontWeight: 900,
                  color: '#f87171',
                  textShadow: '0 0 20px rgba(239, 68, 68, 0.8)',
                  animation: 'shake 0.4s infinite',
                  letterSpacing: '0.05em'
                }}>
                  ⏰ 째깍- 째깍- 미제출 시 즉시 탈락! ⏰
                </div>
              </div>
            )}

            {gameState.status === 'QUESTION_READING' && (
              <div style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                zIndex: 10,
                background: 'rgba(15, 23, 42, 0.55)',
                borderRadius: '16px',
                backdropFilter: 'blur(3px)',
                border: '2px solid rgba(251, 191, 36, 0.5)',
                padding: '16px'
              }}>
                <div style={{ fontSize: isMobile ? '2rem' : '3rem', marginBottom: '6px', animation: 'pulse 1.2s infinite' }}>🎙️</div>
                <div style={{ fontSize: isMobile ? '1.2rem' : '1.8rem', fontWeight: 900, color: '#fef08a', textShadow: '0 0 20px rgba(250, 204, 21, 0.6)', wordBreak: 'keep-all', textAlign: 'center' }}>
                  문제를 낭독하고 있습니다
                </div>
                <div style={{ fontSize: isMobile ? '0.85rem' : '1.1rem', color: '#cbd5e1', marginTop: '6px', textAlign: 'center', wordBreak: 'keep-all' }}>
                  낭독이 완료되면 4개 보기가 오픈되고 타이머가 시작됩니다!
                </div>
              </div>
            )}

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr',
                gap: isMobile ? '10px' : '16px',
                filter: isUrgent ? 'blur(4px)' : (gameState.status === 'QUESTION_READING' ? 'blur(8px)' : 'none'),
                opacity: gameState.status === 'QUESTION_READING' ? 0.45 : 1,
                pointerEvents: gameState.status === 'QUESTION_READING' ? 'none' : 'auto',
                transition: 'all 0.4s ease',
                animation: gameState.status === 'IN_ROUND' ? 'optionsReveal 0.4s ease-out' : 'none'
              }}
            >
              {roundInfo?.options.map((option, idx) => {
                let bg = 'rgba(15, 23, 42, 0.8)';
                let border = '2px solid rgba(255, 255, 255, 0.15)';
                let textColor = '#ffffff';

                if (gameState.status === 'ROUND_RESULT' && roundResult) {
                  if (idx === roundResult.correctAnswerIndex) {
                    bg = 'rgba(34, 197, 94, 0.35)';
                    border = '3px solid #22c55e';
                    textColor = '#86efac';
                  } else {
                    bg = 'rgba(15, 23, 42, 0.4)';
                    textColor = '#64748b';
                  }
                }

                return (
                  <div
                    key={idx}
                    style={{
                      background: bg,
                      border,
                      borderRadius: '14px',
                      padding: isMobile ? '12px 16px' : '20px 28px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      fontSize: isMobile ? '1.05rem' : '1.6rem',
                      fontWeight: 700,
                      color: textColor,
                      transition: 'all 0.3s ease'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center' }}>
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: isMobile ? '32px' : '42px',
                          height: isMobile ? '32px' : '42px',
                          borderRadius: '50%',
                          background: 'rgba(255, 255, 255, 0.15)',
                          marginRight: isMobile ? '10px' : '16px',
                          fontSize: isMobile ? '1rem' : '1.3rem',
                          fontWeight: 900
                        }}
                      >
                        {idx + 1}
                      </span>
                      <span style={{ wordBreak: 'keep-all' }}>{option}</span>
                    </div>

                    {gameState.status === 'ROUND_RESULT' && roundResult && (
                      <div style={{ fontSize: isMobile ? '0.95rem' : '1.3rem', color: idx === roundResult.correctAnswerIndex ? '#4ade80' : '#f87171' }}>
                        {roundResult.distribution[idx] || 0}명 선택
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* 라운드 결과 해설 */}
          {gameState.status === 'ROUND_RESULT' && roundResult && (
            <div
              style={{
                background: 'rgba(15, 23, 42, 0.95)',
                border: '2px solid #6366f1',
                borderRadius: '14px',
                padding: isMobile ? '12px 14px' : '16px 28px',
                display: 'flex',
                flexDirection: isMobile ? 'column' : 'row',
                justifyContent: 'space-between',
                alignItems: isMobile ? 'flex-start' : 'center',
                gap: isMobile ? '8px' : '12px',
                marginBottom: '10px'
              }}
            >
              <div>
                <span style={{ fontSize: isMobile ? '1.05rem' : '1.3rem', fontWeight: 900, color: '#4ade80' }}>
                  정답: 보기 {roundResult.correctAnswerIndex + 1}번
                </span>
                <span style={{ color: '#cbd5e1', fontSize: isMobile ? '0.9rem' : '1.1rem', marginLeft: isMobile ? '0' : '16px', display: isMobile ? 'block' : 'inline', marginTop: isMobile ? '4px' : '0' }}>
                  {roundResult.explanation}
                </span>
              </div>
              <div style={{ fontSize: isMobile ? '0.95rem' : '1.2rem', fontWeight: 800 }}>
                탈락: <span style={{ color: '#ef4444' }}>{roundResult.eliminatedCount}명</span> | 생존:{' '}
                <span style={{ color: '#22c55e' }}>{roundResult.survivorsCount}명</span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 5. 최종 우승자 및 최종 1~10등 명예의 전당 화면 */}
      {gameState.status === 'GAME_OVER' && (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '10px 0' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '10px', flexWrap: 'wrap', justifyContent: 'center' }}>
            <span style={{ fontSize: isMobile ? '2.2rem' : '3rem' }}>👑</span>
            <h1 style={{ fontSize: isMobile ? '1.6rem' : '2.8rem', fontWeight: 900, color: '#facc15', textShadow: '0 0 40px rgba(250, 204, 21, 0.8)', textAlign: 'center' }}>
              {gameState.winner ? `최종 우승: ${gameState.winner.nickname}!` : '서바이벌 퀴즈쇼 종료'}
            </h1>
          </div>

          {/* 최종 1~10등 리더보드 보드 (1~5위, 6~10위 2컬럼 레이아웃) */}
          <div style={{
            background: 'rgba(15, 23, 42, 0.9)',
            border: '2px solid rgba(250, 204, 21, 0.5)',
            borderRadius: '20px',
            padding: isMobile ? '12px 14px' : '16px 24px',
            width: '95%',
            maxWidth: '1100px',
            boxShadow: '0 0 50px rgba(0, 0, 0, 0.6)',
            marginBottom: '16px'
          }}>
            <div style={{ textAlign: 'center', fontSize: isMobile ? '1.1rem' : '1.4rem', fontWeight: 900, color: '#fde047', marginBottom: '12px', display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '8px' }}>
              <span>🏆</span>
              <span>최종 명예의 전당 (TOP 1~10위)</span>
              <span>🏆</span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: '8px' }}>
              {/* 1~5위 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {(gameState.topRankings || []).slice(0, 5).map((r) => {
                  const is1st = r.rank === 1;
                  const is2nd = r.rank === 2;
                  const is3rd = r.rank === 3;
                  const medal = is1st ? '🥇' : is2nd ? '🥈' : is3rd ? '🥉' : `${r.rank}위`;
                  const border = is1st ? '2px solid #eab308' : is2nd ? '1px solid #94a3b8' : is3rd ? '1px solid #b45309' : '1px solid #334155';
                  const bg = is1st ? 'rgba(234, 179, 8, 0.2)' : is2nd ? 'rgba(148, 163, 184, 0.15)' : is3rd ? 'rgba(180, 83, 9, 0.15)' : 'rgba(30, 41, 59, 0.6)';
                  return (
                    <div key={r.token} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: isMobile ? '6px 10px' : '8px 14px', background: bg, border, borderRadius: '10px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? '6px' : '10px' }}>
                        <span style={{ fontSize: isMobile ? '1rem' : '1.2rem', fontWeight: 900, width: '32px', textAlign: 'center' }}>{medal}</span>
                        <span style={{ fontSize: isMobile ? '1rem' : '1.15rem', fontWeight: 800, color: is1st ? '#fde047' : '#f8fafc' }}>{r.nickname}</span>
                        {r.isAlive && <span style={{ fontSize: '0.72rem', background: '#15803d', color: '#86efac', padding: '2px 5px', borderRadius: '4px' }}>생존</span>}
                      </div>
                      <div style={{ fontSize: isMobile ? '0.95rem' : '1.1rem', fontWeight: 800, color: '#38bdf8' }}>{r.score}점</div>
                    </div>
                  );
                })}
              </div>

              {/* 6~10위 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {(gameState.topRankings || []).slice(5, 10).map((r) => {
                  return (
                    <div key={r.token} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: isMobile ? '6px 10px' : '8px 14px', background: 'rgba(30, 41, 59, 0.6)', border: '1px solid #334155', borderRadius: '10px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? '6px' : '10px' }}>
                        <span style={{ fontSize: '0.9rem', fontWeight: 700, color: '#94a3b8', width: '32px', textAlign: 'center' }}>{r.rank}위</span>
                        <span style={{ fontSize: isMobile ? '0.95rem' : '1.05rem', fontWeight: 700, color: '#f1f5f9' }}>{r.nickname}</span>
                      </div>
                      <div style={{ fontSize: isMobile ? '0.95rem' : '1.05rem', fontWeight: 700, color: '#38bdf8' }}>{r.score}점</div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* 결과 유지 안내 배너 */}
          <div style={{
            padding: isMobile ? '8px 16px' : '12px 28px',
            background: 'rgba(99, 102, 241, 0.2)',
            border: '1.5px solid #6366f1',
            borderRadius: '14px',
            color: '#e0e7ff',
            fontSize: isMobile ? '0.9rem' : '1.15rem',
            fontWeight: 800,
            marginBottom: '12px',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '8px'
          }}>
            <span>⏳</span>
            <span>관리자가 다음 게임을 시작하기 전까지 최종 결과 화면이 고정 유지됩니다.</span>
          </div>

          <div style={{ fontSize: isMobile ? '0.85rem' : '1rem', color: '#94a3b8' }}>
            총 참가: {gameState.players.length}명 | 진행 라운드: {gameState.currentRound}R
          </div>
        </div>
      )}
          </div>

          {/* 하단: 도전자 현황 전광판 타일 */}
          {renderBottomStatus(isMobile)}
        </div>

        {/* 우측 채팅창 전용 고정 사이드바 (1/3 비율, 최적 너비 300px~360px 고정) */}
        {!isMobile && (
          <div
            style={{
              flex: '1 1 0%',
              maxWidth: '360px',
              minWidth: '300px',
              height: '100%',
              display: 'flex',
              flexDirection: 'column'
            }}
          >
            {renderTvChatPanel()}
          </div>
        )}
      </div>
    </div>
  );
};
