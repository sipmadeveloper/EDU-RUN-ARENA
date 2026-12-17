import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Play,
  Square,
  Copy,
  Check,
  Users,
  Download,
  Camera,
  Trophy,
  Volume2,
  VolumeX,
  Music,
  SkipForward,
  Link2,
  Grid2x2,
  ChevronDown,
  ChevronUp,
  Zap,
  AlertTriangle,
  Flag,
  Crosshair,
  X,
} from 'lucide-react';
import {
  AVATAR_COLORS,
  type PlayerState,
  type RaceVenueId,
  type RoomStatus,
} from '../types/game';
import {
  CAMERA_PRESET_LIST,
  StadiumArena3D,
  type CameraPresetId,
  type CameraViewMode,
} from './StadiumArena3D';
import { StadiumCountdownOverlay } from './StadiumCountdownOverlay';
import { Loading3D } from './Loading3D';
import { RACE_MUSIC_TRACKS, soundEngine, type RaceMusicTrackId } from '../audio/soundEngine';
import {
  MAX_MATCH_SCORE,
  calcPointsPerQuestion,
  calcTotalLaps,
  formatScoreValue,
} from '../utils/matchScaling';
import {
  formatFriendlyFirestoreError,
  isFirestoreQuotaError,
  subscribeFirestoreQuotaState,
} from '../firebase';
import {
  activatePlayingFirebaseRoom,
  broadcastRoomMusicTrack,
  calibrateServerClock,
  downloadRoomExcelFromFirebase,
  finishFirebaseRoom,
  getSyncedNowMs,
  projectParticipantPhysics,
  startFirebaseRoom,
  subscribeLiveRoom,
  type LiveFirebaseParticipant,
  type LiveFirebaseRoom,
} from '../services/firebaseRaceService';

const EMPTY_ARENA_PLAYERS: PlayerState[] = [];

interface TeacherRoomMonitorProps {
  roomId: string;
  token: string;
  onBack: () => void;
  onOpenResults: (roomId: string) => void;
}

export function TeacherRoomMonitor({
  roomId,
  onBack,
  onOpenResults,
}: TeacherRoomMonitorProps) {
  const [room, setRoom] = useState<LiveFirebaseRoom | null>(null);
  const [players, setPlayers] = useState<PlayerState[]>([]);
  const [countdownVal, setCountdownVal] = useState<number | null>(null);
  const [countdownTotal, setCountdownTotal] = useState<number>(5);
  const [copied, setCopied] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [excelBusy, setExcelBusy] = useState(false);
  const [error, setError] = useState('');
  const [cameraPreset, setCameraPreset] = useState<CameraPresetId>('broadcast');
  const [cameraViewMode, setCameraViewMode] = useState<CameraViewMode>('single');
  const [followedPlayerId, setFollowedPlayerId] = useState<string | null>(null);
  const [showLiveRanking, setShowLiveRanking] = useState(true);
  const [muted, setMuted] = useState(soundEngine.muted);
  const [volume, setVolume] = useState(soundEngine.volume);
  const [musicEnabled, setMusicEnabled] = useState(soundEngine.musicEnabled);
  const [musicTrack, setMusicTrack] = useState<RaceMusicTrackId>(soundEngine.trackId);

  const livePlayersRef = useRef<PlayerState[]>([]);
  const liveVersionRef = useRef(0);
  const lastHudSyncRef = useRef(0);

  const rawRoomRef = useRef<LiveFirebaseRoom | null>(null);
  const rawParticipantsRef = useRef<LiveFirebaseParticipant[]>([]);
  const prevParticipantsMapRef = useRef<Map<string, LiveFirebaseParticipant>>(new Map());
  const lastCountdownTickRef = useRef<number | null>(null);
  const activatingPlayingRef = useRef(false);
  const autoFinishingRef = useRef(false);
  const autoFinishRetryAtRef = useRef(0);
  const autoFinishAttemptsRef = useRef(0);
  const roomFinishedAudioRef = useRef(false);
  const isMountedRef = useRef(true);
  const [quotaPaused, setQuotaPaused] = useState(false);

  useEffect(() => {
    return subscribeFirestoreQuotaState((exhausted) => {
      if (isMountedRef.current) setQuotaPaused(exhausted);
    });
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    calibrateServerClock().catch(() => {});
    const unsub = subscribeLiveRoom(roomId, {
      onRoom: (nextRoom) => {
        if (!isMountedRef.current) return;
        if (!nextRoom) {
          setError('Room tidak ditemukan atau sudah dihapus.');
          return;
        }
        const prevRoom = rawRoomRef.current;
        rawRoomRef.current = nextRoom;
        setRoom(nextRoom);

        if (rawParticipantsRef.current.length > 0) {
          const now = getSyncedNowMs();
          const projected = rawParticipantsRef.current.map((p) =>
            projectParticipantPhysics(p, nextRoom, now)
          );
          livePlayersRef.current = projected;
          liveVersionRef.current += 1;
          lastHudSyncRef.current = performance.now();
          setPlayers(projected);
        }

        if (nextRoom.status === 'finished' && prevRoom?.status !== 'finished') {
          setCameraPreset('finish');
          setCameraViewMode('single');
          setFollowedPlayerId(null);
          if (!roomFinishedAudioRef.current) {
            roomFinishedAudioRef.current = true;
            soundEngine.setHeartbeatTension(0);
            soundEngine.setRaceIntensity(0, { allowAutoSwell: false });
            soundEngine.playFinishWhistle();
            soundEngine.setCrowdMood('victory');
            soundEngine.startVictoryMusic();
          }
        }
      },
      onParticipants: (list) => {
        if (!isMountedRef.current) return;
        const prevMap = prevParticipantsMapRef.current;
        if (prevMap.size > 0) {
          for (const p of list) {
            const old = prevMap.get(p.id);
            if (!old) continue;
            if (!old.finishedAt && p.finishedAt && p.finishedAt > 0) {
              soundEngine.playCrowdCheerAndFanfare();
            }
          }
        }
        prevParticipantsMapRef.current = new Map(list.map((p) => [p.id, p]));
        rawParticipantsRef.current = list;

        const currentRoom = rawRoomRef.current;
        const now = getSyncedNowMs();
        const projected = currentRoom
          ? list.map((p) => projectParticipantPhysics(p, currentRoom, now))
          : list;
        livePlayersRef.current = projected;
        liveVersionRef.current += 1;
        lastHudSyncRef.current = performance.now();
        setPlayers(projected);
      },
      onError: (err) => {
        if (!isMountedRef.current) return;
        if (isFirestoreQuotaError(err)) {
          setQuotaPaused(true);
          return;
        }
        setError(formatFriendlyFirestoreError(err));
      },
    });

    return () => {
      isMountedRef.current = false;
      unsub();
    };
  }, [roomId]);

  // 10 Hz physics projection + countdown transition + auto-finish when all participants finish
  useEffect(() => {
    const id = window.setInterval(() => {
      const r = rawRoomRef.current;
      if (!r) return;
      const now = getSyncedNowMs();
      const rawList = rawParticipantsRef.current;

      // 1. Synchronized countdown + automatic countdown -> playing status update
      if (r.status === 'countdown' && r.startedAtMs > 0) {
        const totalTicks = Math.max(
          3,
          Math.round((r.startedAtMs - (r.countdownStartMs || r.startedAtMs - 5000)) / 1000)
        );
        const remainingSec = Math.max(0, Math.ceil((r.startedAtMs - now) / 1000));
        if (lastCountdownTickRef.current !== remainingSec) {
          lastCountdownTickRef.current = remainingSec;
          setCountdownTotal(totalTicks);
          setCountdownVal(remainingSec);
          if (remainingSec === 0) {
            soundEngine.playStartingPistol();
            soundEngine.playStartWhistle('go');
            soundEngine.setHeartbeatTension(0);
            soundEngine.setCrowdMood('playing');
            soundEngine.setRaceIntensity(0.32, { allowAutoSwell: false });
            window.setTimeout(() => setCountdownVal(null), 1100);
            if (rawList.length > 0) {
              const projectedNow = rawList.map((p) => projectParticipantPhysics(p, r, now));
              livePlayersRef.current = projectedNow;
              lastHudSyncRef.current = performance.now();
              setPlayers(projectedNow);
            }
          } else {
            soundEngine.setCrowdMood('countdown');
            soundEngine.playCountdownBeep(false);
            if (remainingSec === totalTicks) {
              soundEngine.playStartWhistle('ready');
            }
            const tensionRamp = Math.max(0, Math.min(1, (totalTicks - remainingSec + 1) / totalTicks));
            soundEngine.setHeartbeatTension(0.32 + tensionRamp * 0.54);
          }
        }
        if (now >= r.startedAtMs && !activatingPlayingRef.current) {
          activatingPlayingRef.current = true;
          void activatePlayingFirebaseRoom(r.code, rawList.length, r.startedAtMs);
        }
      }

      // 2. Refresh Teacher HUD ranking & roster every 400ms (3D canvas runs directly at 60 FPS from rawParticipantsRef)
      const isPlayingNow =
        r.status === 'playing' || (r.status === 'countdown' && r.startedAtMs > 0 && now >= r.startedAtMs);
      if (isPlayingNow && rawList.length > 0) {
        const nowPerf = performance.now();
        if (nowPerf - lastHudSyncRef.current >= 400) {
          lastHudSyncRef.current = nowPerf;
          const projected = rawList.map((p) => projectParticipantPhysics(p, r, now));
          livePlayersRef.current = projected;
          setPlayers(projected);
        }
      }

      // 3. Auto-finish match once every participant in the room has crossed the finish line
      if (
        isPlayingNow &&
        rawList.length > 0 &&
        !autoFinishingRef.current &&
        autoFinishAttemptsRef.current < 3 &&
        Date.now() >= autoFinishRetryAtRef.current &&
        rawList.every((p) => p.finishedAt && p.finishedAt > 0)
      ) {
        autoFinishingRef.current = true;
        autoFinishAttemptsRef.current += 1;
        finishFirebaseRoom(r.code, {
          room: r,
          participants: rawList,
        }).catch((err) => {
          if (isFirestoreQuotaError(err) || autoFinishAttemptsRef.current >= 3) {
            return;
          }
          autoFinishRetryAtRef.current = Date.now() + 5000;
          autoFinishingRef.current = false;
        });
      }
    }, 100);

    return () => window.clearInterval(id);
  }, []);

  async function handleStartMatch() {
    soundEngine.unlock();
    setActionBusy(true);
    setError('');
    try {
      broadcastRoomMusicTrack(roomId, musicTrack);
      await startFirebaseRoom(roomId, rawParticipantsRef.current.length);
    } catch (err) {
      setError(formatFriendlyFirestoreError(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleFinishMatch() {
    setActionBusy(true);
    setError('');
    try {
      await finishFirebaseRoom(roomId, {
        room: rawRoomRef.current,
        participants: rawParticipantsRef.current,
      });
    } catch (err) {
      setError(formatFriendlyFirestoreError(err));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleDownloadExcel() {
    if (!room || excelBusy) return;
    setExcelBusy(true);
    setError('');
    try {
      await downloadRoomExcelFromFirebase(room.code);
    } catch (err) {
      setError(formatFriendlyFirestoreError(err));
    } finally {
      setExcelBusy(false);
    }
  }

  function handleCopyCode() {
    if (!room) return;
    navigator.clipboard.writeText(room.code).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }

  function handleCopyDirectLink() {
    if (!room) return;
    const directUrl = `${window.location.origin}/?join=${encodeURIComponent(room.code)}`;
    navigator.clipboard.writeText(directUrl).catch(() => {});
    setCopiedLink(true);
    window.setTimeout(() => setCopiedLink(false), 2000);
  }

  function toggleMute() {
    soundEngine.unlock();
    soundEngine.muted = !soundEngine.muted;
    setMuted(soundEngine.muted);
  }

  function handleVolumeChange(nextVol: number) {
    soundEngine.unlock();
    soundEngine.volume = nextVol;
    setVolume(soundEngine.volume);
    if (nextVol > 0 && soundEngine.muted) {
      soundEngine.muted = false;
      setMuted(false);
    }
  }

  function toggleMusic() {
    soundEngine.unlock();
    const next = !musicEnabled;
    soundEngine.musicEnabled = next;
    setMusicEnabled(next);
  }

  function handleCycleTrack() {
    const nextId = soundEngine.cycleMusicTrack();
    setMusicTrack(nextId);
    setMusicEnabled(true);
    if (soundEngine.muted) {
      soundEngine.muted = false;
      setMuted(false);
    }
    broadcastRoomMusicTrack(room?.code || roomId, nextId);
  }

  const activeTrackMeta =
    RACE_MUSIC_TRACKS.find((t) => t.id === musicTrack) ?? RACE_MUSIC_TRACKS[0];

  const activeVenue: RaceVenueId = room?.settings?.venue ?? 'stadium_day';
  const isEffectivePlaying = Boolean(
    room &&
      (room.status === 'playing' ||
        (room.status === 'countdown' && room.startedAtMs > 0 && getSyncedNowMs() >= room.startedAtMs))
  );
  const roomStatus: RoomStatus = isEffectivePlaying ? 'playing' : room?.status ?? 'waiting';
  const totalQuestions = room?.questionCount || 10;
  const totalLaps = room?.totalLaps ?? calcTotalLaps(totalQuestions);

  const audioTelemetry = useMemo(() => {
    if (roomStatus !== 'playing' || players.length === 0) {
      return { hasHighExcitement: false, raceIntensity: 0, heartbeatTension: 0 };
    }
    let leaderProgress = 0;
    let secondProgress = 0;
    let boostingCount = 0;
    let activeCount = 0;

    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p.finishedAt) activeCount++;
      if (p.effectState === 'boost') boostingCount++;
      if (p.progress >= leaderProgress) {
        secondProgress = leaderProgress;
        leaderProgress = p.progress;
      } else if (p.progress > secondProgress) {
        secondProgress = p.progress;
      }
    }

    const boostRatio = Math.min(1, boostingCount / Math.min(players.length, 6));
    const closeBattle =
      players.length >= 2 && leaderProgress >= 0.35
        ? Math.max(0, 1 - Math.abs(leaderProgress - secondProgress) / 0.08)
        : 0;
    const finalStretch = Math.max(0, (leaderProgress - 0.65) / 0.35);

    const raceIntensity = Math.min(
      1,
      leaderProgress * 0.4 + finalStretch * 0.38 + boostRatio * 0.2 + closeBattle * 0.22
    );

    // Broadcast tension heartbeat during final stretch or close photo-finish duels
    let heartbeatTension = 0;
    if (activeCount > 0) {
      if (leaderProgress >= 0.74) {
        heartbeatTension = Math.max(heartbeatTension, 0.22 + ((leaderProgress - 0.74) / 0.26) * 0.66);
      }
      if (leaderProgress >= 0.58 && closeBattle >= 0.45) {
        heartbeatTension = Math.max(heartbeatTension, closeBattle * 0.55);
      }
    }

    const hasHighExcitement = raceIntensity >= 0.55 || leaderProgress >= 0.8 || boostingCount >= 2;
    return {
      hasHighExcitement,
      raceIntensity,
      heartbeatTension: Math.min(1, heartbeatTension),
    };
  }, [roomStatus, players]);

  useEffect(() => {
    soundEngine.startRaceMusic('waiting', activeVenue);

    return () => {
      soundEngine.stopAllRaceAudio();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    soundEngine.setVenue(activeVenue);
  }, [activeVenue]);

  useEffect(() => {
    if (roomStatus === 'finished') {
      soundEngine.setRaceIntensity(0, { heartbeatTension: 0, allowAutoSwell: false });
      soundEngine.setCrowdMood('victory');
      soundEngine.startVictoryMusic();
    } else {
      soundEngine.stopVictoryMusic();
      if (roomStatus === 'countdown') {
        soundEngine.setCrowdMood('countdown');
      } else if (roomStatus === 'playing') {
        soundEngine.setCrowdMood(audioTelemetry.hasHighExcitement ? 'excited' : 'playing');
        soundEngine.setRaceIntensity(audioTelemetry.raceIntensity, {
          heartbeatTension: audioTelemetry.heartbeatTension,
        });
      } else {
        soundEngine.setCrowdMood('waiting');
        soundEngine.setRaceIntensity(0, { heartbeatTension: 0, allowAutoSwell: false });
      }
    }
  }, [
    roomStatus,
    audioTelemetry.hasHighExcitement,
    audioTelemetry.raceIntensity,
    audioTelemetry.heartbeatTension,
  ]);

  const sortedByScore = useMemo(
    () => [...players].sort((a, b) => b.score - a.score || b.progress - a.progress),
    [players]
  );

  const sortedByRaceRank = useMemo(() => {
    return [...players].sort((a, b) => {
      if (roomStatus === 'finished') {
        const ra = a.scoreRank ?? Number.MAX_SAFE_INTEGER;
        const rb = b.scoreRank ?? Number.MAX_SAFE_INTEGER;
        if (ra !== rb) return ra - rb;
        if (b.score !== a.score) return b.score - a.score;
        return (a.finishRank ?? 999) - (b.finishRank ?? 999);
      }
      if (roomStatus === 'waiting' || roomStatus === 'countdown') {
        return a.lane - b.lane;
      }
      const fa = a.finishRank ?? Number.MAX_SAFE_INTEGER;
      const fb = b.finishRank ?? Number.MAX_SAFE_INTEGER;
      if (fa !== fb) return fa - fb;
      if (Math.abs(b.progress - a.progress) > 0.0005) return b.progress - a.progress;
      if (b.score !== a.score) return b.score - a.score;
      return a.lane - b.lane;
    });
  }, [players, roomStatus]);

  const followedPlayer = useMemo(
    () => (followedPlayerId ? players.find((p) => p.id === followedPlayerId) ?? null : null),
    [followedPlayerId, players]
  );

  const followablePlayers = useMemo(
    () =>
      [...players]
        .sort((a, b) => a.name.localeCompare(b.name, 'id', { sensitivity: 'base' }))
        .map((p) => ({ id: p.id, name: p.name, className: p.className })),
    [players]
  );

  function handleSelectFollowedPlayer(playerId: string | null, toggleIfSame = false) {
    const nextId = toggleIfSame && playerId && followedPlayerId === playerId ? null : playerId;
    setFollowedPlayerId(nextId);
    if (
      nextId &&
      cameraViewMode === 'single' &&
      (cameraPreset === 'broadcast' || cameraPreset === 'finish')
    ) {
      setCameraPreset('chase');
    }
  }

  const leaderProgress = sortedByRaceRank[0]?.progress ?? 0;
  const currentLeaderLap = Math.min(totalLaps, Math.floor(leaderProgress * totalLaps) + 1);

  return (
    <div className="min-h-screen bg-[#081226] text-white flex flex-col">
      {/* Top Bar */}
      <div className="px-4 sm:px-6 py-3.5 bg-[#0F2957] border-b border-blue-400/25 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button
            onClick={() => {
              soundEngine.stopAllRaceAudio();
              onBack();
            }}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#081226] border border-white/15 text-sm font-semibold hover:bg-blue-900 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Kembali</span>
          </button>
          <div>
            <div className="text-xs text-[#FACC15] font-semibold">
              MONITOR ROOM GURU · {room?.subject} · Kelas {room?.grade}
              {room
                ? ` · ${room.questionCount} Soal · ${room.totalLaps ?? calcTotalLaps(room.questionCount)} Putaran · ${formatScoreValue(room.pointsPerQuestion ?? calcPointsPerQuestion(room.questionCount))} Poin/Soal`
                : ''}
            </div>
            <h1 className="font-display font-bold text-lg">{room?.name || 'Memuat Room...'}</h1>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-[#081226] border border-white/15">
            <button
              onClick={toggleMusic}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                musicEnabled
                  ? 'bg-[#FF6B1A]/20 text-[#FACC15]'
                  : 'text-slate-400 hover:text-white'
              }`}
              title={musicEnabled ? 'Matikan Musik Latar' : 'Aktifkan Musik Latar'}
            >
              <Music className="w-3.5 h-3.5" />
              <span>{musicEnabled ? activeTrackMeta.title : 'Musik OFF'}</span>
            </button>
            <button
              onClick={handleCycleTrack}
              className="p-1.5 rounded-lg hover:bg-white/10 text-blue-200 hover:text-[#FACC15] cursor-pointer"
              title={`Ganti Lagu (Saat ini: ${activeTrackMeta.title} · ${activeTrackMeta.subtitle})`}
            >
              <SkipForward className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="inline-flex items-center gap-2 px-3 py-2 rounded-xl bg-[#081226] border border-white/15">
            <button
              onClick={toggleMute}
              className="text-white hover:text-[#FACC15] cursor-pointer"
              title={muted ? 'Aktifkan Musik & Suara' : 'Matikan Semua Suara'}
            >
              {muted || volume === 0 ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(e) => handleVolumeChange(Number(e.target.value))}
              aria-label="Volume Musik Pertandingan"
              className="w-16 accent-[#FF6B1A] cursor-pointer"
            />
          </div>

          {room && (
            <>
              <button
                onClick={handleCopyCode}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#081226] border border-[#FACC15]/50 font-mono font-bold text-sm text-[#FACC15] cursor-pointer"
                title="Salin Kode Room"
              >
                <span>KODE: {room.code}</span>
                {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
              </button>
              <button
                onClick={handleCopyDirectLink}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-cyan-950/80 hover:bg-cyan-900 border border-cyan-400/40 font-semibold text-xs text-cyan-200 cursor-pointer"
                title="Salin link langsung agar peserta otomatis masuk ke room ini"
              >
                {copiedLink ? <Check className="w-4 h-4 text-emerald-400" /> : <Link2 className="w-4 h-4" />}
                <span>{copiedLink ? 'Link Tersalin!' : 'Link Peserta'}</span>
              </button>
            </>
          )}

          {room?.status === 'waiting' && (
            <button
              onClick={handleStartMatch}
              disabled={actionBusy || players.length === 0}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#FF6B1A] hover:bg-[#e85d10] disabled:opacity-50 font-display font-bold text-sm text-white cursor-pointer"
            >
              <Play className="w-4 h-4 fill-current" />
              <span>Mulai Pertandingan</span>
            </button>
          )}

          {(room?.status === 'playing' || room?.status === 'countdown') && (
            <button
              onClick={handleFinishMatch}
              disabled={actionBusy}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-500 font-semibold text-sm text-white cursor-pointer"
            >
              <Square className="w-4 h-4 fill-current" />
              <span>Akhiri Pertandingan</span>
            </button>
          )}

          {room?.status === 'finished' && (
            <>
              <button
                onClick={() => {
                  soundEngine.stopAllRaceAudio();
                  onOpenResults(room.id);
                }}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#1D4ED8] hover:bg-blue-600 font-semibold text-sm text-white cursor-pointer"
              >
                <Trophy className="w-4 h-4" />
                <span>Lihat Hasil & Podium</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadExcel}
                disabled={excelBusy}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 font-semibold text-sm text-white cursor-pointer"
              >
                <Download className="w-4 h-4" />
                <span>{excelBusy ? 'Menyiapkan Excel...' : 'Download Excel'}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {quotaPaused && (
        <div className="mx-6 mt-3 p-3 rounded-xl bg-amber-950/70 border border-amber-400/40 text-xs sm:text-sm text-amber-200 flex items-center gap-2">
          <Zap className="w-4 h-4 text-[#FACC15] shrink-0" />
          <span>
            Kuota baca/tulis gratis harian Firebase Spark sedang penuh (otomatis direset besok). Mode Live Relay WebSocket aktif menjaga pertandingan tetap berjalan tanpa mengeluarkan peserta atau guru.
          </span>
        </div>
      )}

      {error && (
        <div className="mx-6 mt-3 p-3 rounded-xl bg-red-950/70 border border-red-400/40 text-sm text-red-200">
          {error}
        </div>
      )}

      {/* Main Split: 3D Broadcast Stadium + Live 30-Player Roster */}
      <div className="flex-1 grid lg:grid-cols-12 min-h-0">
        <div className="lg:col-span-8 relative min-h-[380px]">
          {!room && !error && (
            <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#081226]">
              <Loading3D
                variant="inline"
                size="lg"
                title="Menyiapkan Stadion Monitor 3D..."
                subtitle="Memuat konfigurasi room dan lintasan"
                className="flex-col text-center"
              />
            </div>
          )}
          {room && (
            <StadiumArena3D
              questionCount={room.questionCount}
              maxPlayers={room.settings.maxPlayers}
              players={EMPTY_ARENA_PLAYERS}
              livePlayersRef={livePlayersRef}
              liveRoomRef={rawRoomRef}
              rawParticipantsRef={rawParticipantsRef}
              liveVersionRef={liveVersionRef}
              roomStatus={roomStatus}
              roomName={room.name}
              cameraPreset={cameraPreset}
              cameraViewMode={cameraViewMode}
              followedPlayerId={followedPlayer?.id ?? null}
              followedPlayerName={followedPlayer?.name ?? null}
              followablePlayers={followablePlayers}
              defaultFollowLabel="Otomatis (Terdepan)"
              onSelectFollowedPlayer={(id) => handleSelectFollowedPlayer(id)}
              pipPlacement="bottom-row"
              onSelectCameraPreset={setCameraPreset}
              onChangeCameraViewMode={setCameraViewMode}
              venue={activeVenue}
            />
          )}

          {/* Active Followed Participant Compact Indicator */}
          {followedPlayer && cameraViewMode !== 'quad' && (
            <div className="absolute top-3 right-3 z-30 pointer-events-auto flex items-center gap-2 px-3 py-1.5 rounded-xl bg-[#081226]/92 border border-[#FF6B1A]/70 shadow-xl max-w-[260px]">
              <Crosshair className="w-3.5 h-3.5 text-[#FACC15] shrink-0" />
              <div className="min-w-0">
                <div className="text-[10px] font-bold uppercase tracking-wider text-[#FACC15] leading-tight">
                  Kamera Mengikuti
                </div>
                <div className="text-xs font-bold text-white truncate leading-tight">
                  {followedPlayer.name}{' '}
                  <span className="font-mono text-[10px] text-cyan-300 font-semibold">
                    · {Math.round(followedPlayer.progress * 100)}%
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleSelectFollowedPlayer(null)}
                className="p-1 rounded-lg bg-white/10 hover:bg-white/20 text-slate-200 hover:text-white cursor-pointer shrink-0"
                title="Kembali ke kamera otomatis (peserta terdepan)"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Live Race Ranking Board Overlay inside Teacher Preview */}
          {room &&
            (roomStatus === 'playing' || roomStatus === 'countdown' || roomStatus === 'finished') &&
            sortedByRaceRank.length > 0 && (
              <div
                className={`absolute left-3 z-30 pointer-events-auto max-w-[calc(100%-24px)] ${
                  cameraViewMode === 'quad' ? 'top-10' : 'top-3'
                }`}
              >
                <div className="rounded-xl bg-[#081226]/92 border border-blue-400/40 shadow-2xl overflow-hidden w-[248px] sm:w-[278px]">
                  <button
                    type="button"
                    onClick={() => setShowLiveRanking((v) => !v)}
                    className="w-full px-3 py-2 bg-[#0F2957]/95 border-b border-blue-400/25 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-blue-900/90"
                    title={showLiveRanking ? 'Perkecil Papan Peringkat' : 'Tampilkan Papan Peringkat'}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Trophy className="w-3.5 h-3.5 text-[#FACC15] shrink-0" />
                      <div className="min-w-0">
                        <div className="font-display font-extrabold text-[11px] tracking-wide text-white leading-tight truncate">
                          {roomStatus === 'finished' ? 'PERINGKAT AKHIR' : 'PERINGKAT URUTAN LIVE'}
                        </div>
                        <div className="text-[10px] font-mono text-cyan-300 leading-tight">
                          {roomStatus === 'playing'
                            ? `Putaran ${currentLeaderLap}/${totalLaps} · ${sortedByRaceRank.length} Pelari`
                            : roomStatus === 'countdown'
                            ? `Garis Start · ${sortedByRaceRank.length} Pelari`
                            : `Selesai · ${sortedByRaceRank.length} Pelari`}
                        </div>
                      </div>
                    </div>
                    <span className="p-1 rounded bg-[#081226]/80 text-slate-200 shrink-0">
                      {showLiveRanking ? (
                        <ChevronUp className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5" />
                      )}
                    </span>
                  </button>

                  {showLiveRanking && (
                    <div className="max-h-[215px] sm:max-h-[270px] overflow-y-auto divide-y divide-white/10">
                      {sortedByRaceRank.map((p, idx) => {
                        const rankNum = idx + 1;
                        const cHex =
                          AVATAR_COLORS.find((c) => c.id === p.avatar.color)?.hex || '#2563EB';
                        const pct = Math.round(p.progress * 100);
                        const isFollowed = followedPlayer?.id === p.id;
                        const rankBadgeClass =
                          rankNum === 1
                            ? 'bg-[#FACC15] text-[#081226]'
                            : rankNum === 2
                            ? 'bg-slate-200 text-[#081226]'
                            : rankNum === 3
                            ? 'bg-orange-400 text-[#081226]'
                            : 'bg-slate-800 text-slate-200';
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => handleSelectFollowedPlayer(p.id, true)}
                            className={`w-full text-left px-2.5 py-1.5 transition-colors cursor-pointer ${
                              isFollowed
                                ? 'bg-[#FF6B1A]/22 border-l-2 border-[#FF6B1A]'
                                : 'hover:bg-white/10'
                            }`}
                            title={
                              isFollowed
                                ? `Sedang mengikuti ${p.name} (klik untuk kembali ke otomatis)`
                                : `Klik agar kamera mengikuti ${p.name}`
                            }
                          >
                            <div className="flex items-center justify-between gap-2 text-[11px]">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span
                                  className={`w-5 h-5 rounded-md flex items-center justify-center font-mono font-extrabold text-[10px] shrink-0 ${rankBadgeClass}`}
                                >
                                  {rankNum}
                                </span>
                                <span
                                  className="w-2.5 h-2.5 rounded-full shrink-0 border border-white/40"
                                  style={{ backgroundColor: cHex }}
                                />
                                <div className="min-w-0">
                                  <div className="font-semibold text-white truncate leading-tight flex items-center gap-1">
                                    <span className="truncate">{p.name}</span>
                                    {isFollowed && (
                                      <Crosshair className="w-3 h-3 text-[#FACC15] shrink-0" />
                                    )}
                                  </div>
                                  <div className="flex items-center gap-1.5 text-[10px] text-slate-300 leading-tight">
                                    <span className="truncate">{p.className}</span>
                                    {p.finishedAt ? (
                                      <span className="inline-flex items-center gap-0.5 text-[#FACC15] font-bold">
                                        <Flag className="w-2.5 h-2.5" /> FINISH
                                      </span>
                                    ) : p.effectState === 'boost' ? (
                                      <span className="inline-flex items-center gap-0.5 text-cyan-300 font-bold">
                                        <Zap className="w-2.5 h-2.5" /> BOOST
                                      </span>
                                    ) : p.effectState === 'penalty' ? (
                                      <span className="inline-flex items-center gap-0.5 text-amber-300 font-bold">
                                        <AlertTriangle className="w-2.5 h-2.5" /> JALAN SANTAI
                                      </span>
                                    ) : null}
                                  </div>
                                </div>
                              </div>

                              <div className="text-right shrink-0">
                                <div className="font-mono font-bold text-[#FACC15] tabular-nums leading-tight">
                                  {formatScoreValue(p.score)}p
                                </div>
                                <div className="font-mono text-[10px] text-cyan-300 tabular-nums leading-tight">
                                  {pct}%
                                </div>
                              </div>
                            </div>
                            <div className="mt-1 w-full h-1 rounded-full bg-slate-800 overflow-hidden">
                              <div
                                className={`h-full transition-all duration-300 ${
                                  p.finishedAt
                                    ? 'bg-[#FACC15]'
                                    : p.effectState === 'boost'
                                    ? 'bg-cyan-400'
                                    : p.effectState === 'penalty'
                                    ? 'bg-rose-400'
                                    : 'bg-[#FF6B1A]'
                                }`}
                                style={{ width: `${Math.min(100, Math.max(2, pct))}%` }}
                              />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}

          {countdownVal !== null && (
            <StadiumCountdownOverlay value={countdownVal} total={countdownTotal} />
          )}

          <div className="absolute bottom-3 left-3 right-3 z-30 flex flex-wrap items-center justify-between gap-2 pointer-events-none">
            <div className="flex flex-wrap items-center gap-1.5 pointer-events-auto">
              {CAMERA_PRESET_LIST.map((cam) => (
                <button
                  key={cam.id}
                  type="button"
                  onClick={() => {
                    setCameraPreset(cam.id);
                    if (cameraViewMode === 'quad') setCameraViewMode('single');
                  }}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                    cameraPreset === cam.id && cameraViewMode !== 'quad'
                      ? 'bg-[#FF6B1A] text-white'
                      : 'bg-[#081226]/92 border border-white/20 text-slate-200 hover:bg-[#0F2957]'
                  }`}
                  title={`${cam.camCode} · ${cam.label}`}
                >
                  <Camera className="w-3.5 h-3.5" />
                  <span className="font-mono text-[11px] opacity-90">{cam.camCode}</span>
                  <span className="hidden sm:inline">{cam.shortLabel}</span>
                </button>
              ))}

              <button
                type="button"
                onClick={() =>
                  setCameraViewMode((prev) =>
                    prev === 'single' ? 'pip' : prev === 'pip' ? 'quad' : 'single'
                  )
                }
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer border ${
                  cameraViewMode !== 'single'
                    ? 'bg-[#1D4ED8] border-blue-400/50 text-white'
                    : 'bg-[#081226]/92 border-white/20 text-slate-200 hover:bg-[#0F2957]'
                }`}
                title="Ubah tampilan Live Preview 4 Kamera (PiP / Grid 2x2 / 1 Layar)"
              >
                <Grid2x2 className="w-3.5 h-3.5 text-[#FACC15]" />
                <span>
                  {cameraViewMode === 'quad'
                    ? 'Grid 2×2'
                    : cameraViewMode === 'pip'
                    ? 'Live 4 Cam'
                    : 'Buka 4 Cam'}
                </span>
              </button>

              {followablePlayers.length > 0 && (
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#081226]/92 border border-white/20 text-xs font-semibold text-white">
                  <Crosshair className="w-3.5 h-3.5 text-[#FACC15] shrink-0" />
                  <select
                    aria-label="Pilih nama peserta untuk diikuti kamera"
                    value={followedPlayer?.id ?? ''}
                    onChange={(e) => handleSelectFollowedPlayer(e.target.value || null)}
                    className="bg-[#081226] text-white text-xs font-semibold focus:outline-none max-w-[160px] sm:max-w-[200px] cursor-pointer"
                  >
                    <option value="">Ikuti: Otomatis (Terdepan)</option>
                    {followablePlayers.map((fp) => (
                      <option key={fp.id} value={fp.id}>
                        {fp.name}
                        {fp.className ? ` (${fp.className})` : ''}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          </div>
        </div>

        <div className="lg:col-span-4 bg-[#0F2957] border-l border-blue-400/25 p-4 flex flex-col max-h-[600px] lg:max-h-none overflow-hidden">
          <div className="flex items-center justify-between pb-3 border-b border-white/10">
            <div className="flex items-center gap-2 font-display font-bold text-base">
              <Users className="w-4 h-4 text-[#FF6B1A]" />
              <span>
                Peserta Bergabung ({players.length}/{room?.settings.maxPlayers || 30})
              </span>
            </div>
            <span className="text-xs font-semibold text-cyan-300">
              {roomStatus === 'waiting'
                ? 'Menunggu'
                : roomStatus === 'playing'
                ? 'Berlangsung'
                : roomStatus === 'countdown'
                ? 'Hitung Mundur'
                : 'Selesai'}
            </span>
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-white/10 mt-2">
            {sortedByScore.length === 0 ? (
              <div className="py-10 px-4 flex flex-col items-center text-center gap-3">
                <Loading3D
                  variant="inline"
                  size="md"
                  title="Menunggu Peserta Bergabung..."
                  subtitle={`Bagikan kode ${room?.code || '...'} kepada siswa untuk masuk ke garis start.`}
                  className="flex-col text-center"
                />
              </div>
            ) : (
              sortedByScore.map((p, idx) => {
                const cHex = AVATAR_COLORS.find((c) => c.id === p.avatar.color)?.hex || '#2563EB';
                const isFollowed = followedPlayer?.id === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => handleSelectFollowedPlayer(p.id, true)}
                    className={`w-full text-left py-2.5 px-2 rounded-lg flex items-center justify-between gap-2 text-xs transition-colors cursor-pointer ${
                      isFollowed
                        ? 'bg-[#FF6B1A]/20 ring-1 ring-inset ring-[#FF6B1A]/70'
                        : 'hover:bg-white/5'
                    }`}
                    title={
                      isFollowed
                        ? `Kamera sedang mengikuti ${p.name} (klik untuk kembali ke otomatis)`
                        : `Klik agar kamera live preview mengikuti ${p.name}`
                    }
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="font-mono font-bold text-slate-400 w-5">#{idx + 1}</span>
                      <span
                        className="w-3.5 h-3.5 rounded-full shrink-0 border border-white/30"
                        style={{ backgroundColor: cHex }}
                      />
                      <div className="min-w-0">
                        <div className="font-semibold text-white truncate flex items-center gap-1.5">
                          <span className="truncate">{p.name}</span>
                          {!p.connected && (
                            <span className="text-[10px] text-rose-300 shrink-0">(Offline)</span>
                          )}
                          {isFollowed && (
                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#FF6B1A] text-[9px] font-bold text-white shrink-0">
                              <Crosshair className="w-2.5 h-2.5" />
                              IKUTI
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-300">
                          {p.className} · Soal {p.answeredCount}/{room?.questionCount}
                        </div>
                      </div>
                    </div>

                    <div className="text-right shrink-0">
                      <div className="font-mono font-bold text-[#FACC15] tabular-nums">
                        {formatScoreValue(p.score)} / {room?.maxScore ?? MAX_MATCH_SCORE}
                      </div>
                      <div className="font-mono text-[11px] text-cyan-300 tabular-nums">
                        {Math.round(p.progress * 100)}%
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
