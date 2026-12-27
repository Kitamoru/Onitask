'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, Mic, Square } from 'lucide-react';
import { SectionHeader } from '@/components/ui/desk-ui/SectionHeader';
import { TextArea } from '@/components/ui/desk-ui/TextArea';
import { TextInput } from '@/components/ui/desk-ui/TextInput';
import { Button } from '@/components/ui/desk-ui/Button';
import { NotchedPanel } from '@/components/ui/desk-ui/NotchedPanel';
import { ToggleSwitch } from '@/components/ui/desk-ui/ToggleSwitch';
import { cn } from '@/lib/cn';
import { OrbitLoader } from '@/components/shared/OrbitLoader';
import { useTelegramAuth } from '@/hooks/useTelegramAuth';
import { useData } from '@/contexts/DataContext';
import { useVoiceRecorder } from '@/hooks/useVoiceRecorder';
import { getCurrentInitData } from '@/lib/telegramInitData';
import {
  boardPrefixExample,
  isValidBoardPrefix,
  sanitizeBoardPrefixInput,
  suggestBoardPrefix,
} from '@/lib/boardPrefix';
import {
  BOARD_SETUP_MAX_CONTEXT_LENGTH,
  BOARD_SUMMARY_MAX_LENGTH,
  DEFAULT_BOARD_SETTINGS,
  buildBoardCreationPayload,
  type BoardSetupSettings,
} from '@/lib/boardOnboarding';
import { markCreateTaskHighlight } from '@/lib/onboardingHighlight';

const WAVEFORM_BAR_COUNT = 44;

function formatRecordingTime(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

const CONTEXT_PROMPTS = [
  'Чем занимается команда или проект?',
  'Какие задачи и этапы работы?',
  'Что важно знать ассистенту: термины, правила, ограничения?',
  'Планируете ли спринты, оценки и дедлайны?',
];

const SETTING_OPTIONS: Array<{
  key: keyof BoardSetupSettings;
  title: string;
  hint: string;
}> = [
  { key: 'sprint_enabled', title: 'Спринты', hint: 'Планирование работы по спринтам' },
  { key: 'story_points_enabled', title: 'Оценка задач', hint: 'Story points и трудозатраты' },
  { key: 'cognitive_budget_enabled', title: 'Контроль нагрузки', hint: 'Когнитивный бюджет команды' },
  {
    key: 'deadline_signals_enabled',
    title: 'Светофор дедлайнов',
    hint: 'Предупреждения за 3 дня и за 1 день до срока',
  },
];

interface PrefixStatus {
  checking: boolean;
  available: boolean | null;
  suggestion: string | null;
}

export function BoardOnboardingFlow() {
  const router = useRouter();
  const { isLoading: authLoading, error: authError, refresh, initData } = useTelegramAuth();
  const { state, setActiveWorkspace } = useData();

  const [step, setStep] = useState<'form' | 'review'>('form');
  const [name, setName] = useState('');
  const [prefix, setPrefix] = useState('');
  const [prefixTouched, setPrefixTouched] = useState(false);
  const [prefixCheckNonce, setPrefixCheckNonce] = useState(0);
  const [prefixStatus, setPrefixStatus] = useState<PrefixStatus>({
    checking: false,
    available: null,
    suggestion: null,
  });
  const [context, setContext] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  const [summary, setSummary] = useState('');
  const [settings, setSettings] = useState<BoardSetupSettings>({ ...DEFAULT_BOARD_SETTINGS });
  const [fallbackNote, setFallbackNote] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hasBoards = state.workspaces.items.length > 0;
  const initDataValue = initData || getCurrentInitData() || '';

  const handleTranscribed = useCallback((text: string) => {
    const addition = text.trim();
    if (!addition) return;
    setContext((prev) => {
      const next = prev.trim() ? `${prev.trimEnd()} ${addition}` : addition;
      return next.slice(0, BOARD_SETUP_MAX_CONTEXT_LENGTH);
    });
  }, []);

  const {
    state: recState,
    error: recError,
    start: startRec,
    stop: stopRec,
  } = useVoiceRecorder({ initData: initDataValue, onTranscribed: handleTranscribed });

  const [waveformBars, setWaveformBars] = useState<number[]>(() =>
    new Array(WAVEFORM_BAR_COUNT).fill(3),
  );
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const animFrameRef = useRef<number | null>(null);
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const dataArrayRef = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);

  // Автостоп записи через 60 секунд — ограничивает размер аудио и время STT.
  useEffect(() => {
    if (recState !== 'recording') return;
    const timer = setTimeout(() => stopRec(), 60_000);
    return () => clearTimeout(timer);
  }, [recState, stopRec]);

  // Таймер и волна во время записи — как в «Создать задачу».
  useEffect(() => {
    if (recState === 'recording') {
      setRecordingSeconds(0);
      timerIntervalRef.current = setInterval(() => {
        setRecordingSeconds((s) => s + 1);
      }, 1000);

      const setupAnalyser = async () => {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const AudioContextCtor =
            window.AudioContext ||
            (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (!AudioContextCtor) return;
          const audioContext = new AudioContextCtor();
          audioContextRef.current = audioContext;
          const analyser = audioContext.createAnalyser();
          analyser.fftSize = 256;
          analyserRef.current = analyser;
          const bufferLength = analyser.frequencyBinCount;
          dataArrayRef.current = new Uint8Array(bufferLength);

          const source = audioContext.createMediaStreamSource(stream);
          sourceRef.current = source;
          source.connect(analyser);
          if (audioContext.state === 'suspended') {
            await audioContext.resume();
          }
        } catch (err) {
          console.error('onboarding: failed to setup audio analyser', err);
        }
      };
      void setupAnalyser();

      let frameId: number | null = null;
      let isCancelled = false;

      const updateWaveform = () => {
        if (isCancelled || recState !== 'recording') return;
        if (analyserRef.current && dataArrayRef.current) {
          analyserRef.current.getByteFrequencyData(dataArrayRef.current);
          const data = dataArrayRef.current;
          const step = Math.floor(data.length / WAVEFORM_BAR_COUNT);
          const bars = new Array(WAVEFORM_BAR_COUNT).fill(0).map((_, i) => {
            let sum = 0;
            for (let j = 0; j < step; j++) {
              const idx = i * step + j;
              if (idx < data.length) sum += data[idx];
            }
            const avg = sum / step;
            return Math.max(3, Math.min(28, (avg / 255) * 25 + 3));
          });
          setWaveformBars(bars);
        }
        frameId = requestAnimationFrame(updateWaveform);
      };

      frameId = requestAnimationFrame(updateWaveform);
      animFrameRef.current = frameId;

      return () => {
        isCancelled = true;
        if (frameId !== null) {
          cancelAnimationFrame(frameId);
          animFrameRef.current = null;
        }
        if (timerIntervalRef.current) {
          clearInterval(timerIntervalRef.current);
          timerIntervalRef.current = null;
        }
        if (sourceRef.current) {
          try {
            sourceRef.current.disconnect();
          } catch {
            // ignore
          }
          sourceRef.current = null;
        }
        if (audioContextRef.current) {
          try {
            audioContextRef.current.close();
          } catch {
            // ignore
          }
          audioContextRef.current = null;
        }
        analyserRef.current = null;
        dataArrayRef.current = null;
      };
    }

    if (animFrameRef.current !== null) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    if (timerIntervalRef.current) {
      clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
    if (recState === 'idle' || recState === 'error') {
      setWaveformBars(new Array(WAVEFORM_BAR_COUNT).fill(3));
      setRecordingSeconds(0);
    }
    return undefined;
  }, [recState]);

  // Префикс следует за названием, пока пользователь не правил его вручную.
  useEffect(() => {
    if (prefixTouched) return;
    setPrefix(name.trim() ? suggestBoardPrefix(name) : '');
  }, [name, prefixTouched]);

  // Проверка занятости префикса с дебаунсом.
  useEffect(() => {
    if (!isValidBoardPrefix(prefix)) {
      setPrefixStatus({ checking: false, available: null, suggestion: null });
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    setPrefixStatus({ checking: true, available: null, suggestion: null });

    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/workspaces/slug-availability?slug=${encodeURIComponent(prefix.toLowerCase())}`,
          {
            headers: { 'x-telegram-init-data': initDataValue },
            signal: controller.signal,
          },
        );
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        if (res.ok && data?.success) {
          setPrefixStatus({
            checking: false,
            available: Boolean(data.available),
            suggestion: typeof data.suggestion === 'string' ? data.suggestion : null,
          });
        } else {
          // Не блокируем создание из-за проверки: сервер всё равно проверит slug.
          setPrefixStatus({ checking: false, available: true, suggestion: null });
        }
      } catch (err) {
        if (cancelled) return;
        if ((err as { name?: string })?.name === 'AbortError') return;
        setPrefixStatus({ checking: false, available: true, suggestion: null });
      }
    }, 350);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [prefix, prefixCheckNonce, initDataValue]);

  const handlePrefixChange = (raw: string) => {
    const value = sanitizeBoardPrefixInput(raw);
    setPrefixTouched(value.length > 0);
    setPrefix(value);
  };

  const prefixValid = isValidBoardPrefix(prefix);
  const canCreateBase =
    name.trim().length > 0 &&
    prefixValid &&
    prefixStatus.available !== false &&
    !submitting;
  const canAnalyze = canCreateBase && context.trim().length > 0 && !analyzing;
  const canSkip = canCreateBase && !analyzing;

  const submitBoard = async (payloadSummary: string, payloadSettings: BoardSetupSettings) => {
    if (submitting || !name.trim() || !isValidBoardPrefix(prefix)) return;
    setSubmitting(true);
    setError(null);
    try {
      const payload = buildBoardCreationPayload({
        initData: getCurrentInitData() || initDataValue,
        name,
        prefix,
        summary: payloadSummary,
        settings: payloadSettings,
      });
      const res = await fetch('/api/workspaces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success) {
        const isSlugTaken =
          res.status === 409 ||
          json?.error === 'slug_taken' ||
          json?.code === '23505' ||
          (typeof json?.details === 'string' && json.details.includes('slug'));
        if (isSlugTaken) {
          setError('Такой префикс уже занят — выберите другой.');
          setStep('form');
          setPrefixStatus((prev) => ({
            ...prev,
            checking: false,
            available: false,
          }));
          setPrefixCheckNonce((value) => value + 1);
          return;
        }
        throw new Error(
          typeof json?.message === 'string'
            ? json.message
            : typeof json?.error === 'string'
              ? json.error
              : 'Не удалось создать доску',
        );
      }
      const workspace = json?.data?.workspace;
      if (!workspace?.id) throw new Error('Сервер не вернул созданную доску');

      markCreateTaskHighlight(String(workspace.id));
      try {
        await refresh();
        await setActiveWorkspace(String(workspace.id));
      } catch (navErr) {
        console.error('onboarding: refresh/active workspace failed', navErr);
      }
      router.replace('/flowboard');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось создать доску');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAnalyze = async () => {
    if (!canAnalyze) return;
    setAnalyzing(true);
    setError(null);
    const rawContext = context.trim().slice(0, BOARD_SETUP_MAX_CONTEXT_LENGTH);
    try {
      const res = await fetch('/api/ai/board-setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          init_data: getCurrentInitData() || initDataValue,
          name: name.trim(),
          context: rawContext,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || typeof data.summary !== 'string' || !data.settings) {
        throw new Error('board_setup_failed');
      }
      setSummary(String(data.summary).slice(0, BOARD_SUMMARY_MAX_LENGTH));
      setSettings({
        sprint_enabled: data.settings.sprint_enabled === true,
        story_points_enabled: data.settings.story_points_enabled === true,
        cognitive_budget_enabled: data.settings.cognitive_budget_enabled === true,
        deadline_signals_enabled: data.settings.deadline_signals_enabled === true,
      });
      setFallbackNote(Boolean(data.fallback));
    } catch {
      setSummary(rawContext.slice(0, BOARD_SUMMARY_MAX_LENGTH));
      setSettings({ ...DEFAULT_BOARD_SETTINGS });
      setFallbackNote(true);
    } finally {
      setAnalyzing(false);
      setStep('review');
    }
  };

  const handleSkip = async () => {
    if (!canSkip) return;
    setError(null);
    await submitBoard('', { ...DEFAULT_BOARD_SETTINGS });
  };

  if (authLoading) {
    return (
      <div
        className="flex min-h-dvh items-center justify-center"
        style={{ backgroundColor: '#0A0A0A' }}
      >
        <OrbitLoader />
      </div>
    );
  }

  if (authError) {
    return (
      <div
        className="flex min-h-dvh items-center justify-center p-4"
        style={{ backgroundColor: '#0A0A0A' }}
      >
        <p style={{ color: '#EF4444', fontFamily: 'system-ui', textAlign: 'center' }}>
          Ошибка авторизации. Откройте приложение через Telegram Web App.
        </p>
      </div>
    );
  }

  const recording = recState === 'recording';
  const processing = recState === 'processing';
  const voiceDisabled = analyzing || submitting || processing;

  return (
    <main
      className="min-h-[var(--tg-viewport-stable-height)] bg-bg"
      style={{
        paddingTop: 'max(64px, var(--tg-content-safe-top, 0px))',
        // У пользователя с досками здесь есть нижнее меню — резервируем место;
        // у нового пользователя меню нет, отступ только под safe-area.
        ...(hasBoards
          ? { paddingBottom: 'calc(var(--size-bottom-menu-height) + 16px)' }
          : { paddingBottom: 'calc(1rem + env(safe-area-inset-bottom, 0px))' }),
      }}
    >
      <div className="mx-auto flex w-full max-w-md flex-col gap-6 px-4 pb-8">
        {error && (
          <div
            className="rounded-[10px] bg-accent-amber/10 px-4 py-2 text-sm text-[#F59E0B]"
            role="alert"
          >
            {error}
          </div>
        )}

        {step === 'form' ? (
          <>
            <div>
              <h1 className="text-[22px] font-medium leading-7 text-text">Новая доска</h1>
              <p className="mt-1 text-[13px] leading-5 text-text-muted">
                Название и рассказ о работе — остальное соберём сами.
              </p>
            </div>

            <section>
              <SectionHeader title="Основное" />
              <div className="flex flex-col gap-3">
                <TextInput
                  corner="panel"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Название доски"
                  maxLength={21}
                  disabled={analyzing || submitting}
                />
                <div>
                  <TextInput
                    corner="panel"
                    prefix="@"
                    value={prefix}
                    onChange={(event) => handlePrefixChange(event.target.value)}
                    placeholder="pref"
                    maxLength={4}
                    autoCapitalize="none"
                    autoCorrect="off"
                    disabled={analyzing || submitting}
                  />
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-text-faint">
                    {prefixValid ? (
                      <span>Пример: {boardPrefixExample(prefix)}</span>
                    ) : (
                      <span>4 латинские буквы — сгенерируем из названия</span>
                    )}
                    {prefixStatus.checking && <span>· проверяем…</span>}
                    {prefixStatus.available === true && (
                      <span className="text-signal-green">· свободен</span>
                    )}
                    {prefixStatus.available === false && (
                      <span className="text-signal-yellow">
                        · занят
                        {prefixStatus.suggestion ? (
                          <>
                            {' '}
                            <button
                              type="button"
                              className="underline"
                              onClick={() => {
                                setPrefix(prefixStatus.suggestion!);
                                setPrefixTouched(true);
                              }}
                            >
                              занять {prefixStatus.suggestion}
                            </button>
                          </>
                        ) : null}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-[12px] leading-4 text-text-faint">
                    Используется в номерах задач (например,{' '}
                    {prefixValid ? boardPrefixExample(prefix) : 'PREF-1'}) и не меняется после
                    создания.
                  </p>
                </div>
              </div>
            </section>

            <section>
              <SectionHeader title="Контекст доски" />
              <div className="relative">
                <TextArea
                  corner="panel"
                  value={context}
                  onChange={setContext}
                  placeholder="Расскажите о проекте, задачах и правилах работы — я запомню контекст, его можно будет поправить в любой момент."
                  maxLength={BOARD_SETUP_MAX_CONTEXT_LENGTH}
                  disabled={analyzing || submitting || recording}
                  aria-label="Контекст доски"
                  className={cn(
                    'min-h-[160px] pr-14',
                    recording && 'pointer-events-none opacity-0',
                  )}
                />
                {recording && (
                  <div className="pointer-events-none absolute inset-0 flex items-center gap-2.5 px-3 pr-16">
                    <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-red-500" />
                    <span className="shrink-0 text-sm tabular-nums text-text-muted">
                      {formatRecordingTime(recordingSeconds)}
                    </span>
                    <div className="flex flex-1 items-center gap-[3px] overflow-hidden">
                      {waveformBars.map((height, index) => (
                        <span
                          key={index}
                          className="shrink-0 rounded-sm"
                          style={{
                            width: 3,
                            height: `${height}px`,
                            backgroundColor: 'var(--color-accent-amber)',
                            opacity: height <= 3 ? 0.3 : 0.9,
                          }}
                        />
                      ))}
                    </div>
                  </div>
                )}
                <NotchedPanel
                  corner="action"
                  radius={4}
                  notch={8}
                  borderWidth={1}
                  border={recording ? 'var(--color-error)' : 'var(--color-line-strong)'}
                  fill="#101010"
                  className="absolute bottom-2 right-2"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (recording) stopRec();
                      else if (!voiceDisabled) void startRec();
                    }}
                    disabled={voiceDisabled}
                    className="flex items-center justify-center p-3 transition-all active:scale-95"
                    style={{
                      width: 44,
                      height: 44,
                      opacity: voiceDisabled ? 0.32 : 1,
                      cursor: voiceDisabled ? 'not-allowed' : 'pointer',
                      color: voiceDisabled
                        ? 'var(--color-text-muted)'
                        : 'var(--color-text-primary)',
                    }}
                    aria-label={recording ? 'Остановить запись' : 'Голосовой ввод'}
                  >
                    {recording ? (
                      <Square className="h-4 w-4 fill-current" />
                    ) : processing ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Mic className="h-4 w-4" />
                    )}
                  </button>
                </NotchedPanel>
              </div>
              <div className="mt-1.5 flex items-center justify-between gap-2 text-[12px] text-text-faint">
                <span>
                  {context.length}/{BOARD_SETUP_MAX_CONTEXT_LENGTH}
                </span>
                <span>
                  {recording
                    ? 'Идёт запись…'
                    : processing
                      ? 'Распознаём…'
                      : 'Текстом или голосом до 60 сек.'}
                </span>
              </div>
              {recState === 'error' && recError && (
                <p className="mt-2 text-[12px] leading-4 text-red-400">
                  Не удалось распознать голос: {recError}. Можно ввести текст вручную.
                </p>
              )}

              <ul className="mt-4 flex flex-col gap-1.5 rounded-md border border-white/10 bg-white/[0.03] px-3 py-2.5 text-[12px] leading-4 text-text-muted">
                {CONTEXT_PROMPTS.map((prompt) => (
                  <li key={prompt}>• {prompt}</li>
                ))}
              </ul>
            </section>

            <div className="flex flex-col gap-2">
              <Button
                variant="solid"
                type="button"
                onClick={() => void handleAnalyze()}
                disabled={!canAnalyze}
              >
                {analyzing ? 'Собираем доску…' : 'Собрать доску'}
              </Button>
              <Button
                variant="outline"
                type="button"
                onClick={() => void handleSkip()}
                disabled={!canSkip}
              >
                {submitting ? 'Создаём…' : 'Пропустить и создать по умолчанию'}
              </Button>
              <p className="text-center text-[12px] leading-4 text-text-faint">
                Настройки можно изменить позже: Стол → нужная доска → Редактировать.
              </p>
            </div>
          </>
        ) : (
          <>
            <div>
              <h1 className="text-[22px] font-medium leading-7 text-text">
                Проверьте, что получилось
              </h1>
              <p className="mt-1 text-[13px] leading-5 text-text-muted">
                Контекст и настройки можно поправить перед созданием.
              </p>
            </div>

            <section>
              <SectionHeader title="Контекст доски" />
              <TextArea
                corner="panel"
                value={summary}
                onChange={setSummary}
                placeholder="Можно оставить пустым — заполните позже"
                maxLength={BOARD_SUMMARY_MAX_LENGTH}
                disabled={submitting}
              />
              <p className="mt-1.5 text-right text-[12px] text-text-faint">
                {summary.length}/{BOARD_SUMMARY_MAX_LENGTH}
              </p>
              {fallbackNote && (
                <p className="mt-1 text-[12px] leading-4 text-text-muted">
                  Не удалось обработать текст автоматически — используем ваш вариант. Настройки
                  можно включить вручную.
                </p>
              )}
            </section>

            <section>
              <SectionHeader title="Настройки" />
              <div className="flex flex-col gap-2">
                {SETTING_OPTIONS.map((option) => (
                  <div
                    key={option.key}
                    className="flex items-center justify-between gap-3 rounded-md border border-white/10 bg-white/[0.03] px-3 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="text-[14px] text-text">{option.title}</div>
                      <div className="text-[12px] leading-4 text-text-muted">{option.hint}</div>
                    </div>
                    <ToggleSwitch
                      checked={settings[option.key]}
                      onChange={(checked) =>
                        setSettings((prev) => ({ ...prev, [option.key]: checked }))
                      }
                      label={option.title}
                      disabled={submitting}
                    />
                  </div>
                ))}
              </div>
              <p className="mt-2 text-[12px] leading-4 text-text-faint">
                Настройки можно изменить в любой момент: Стол → нужная доска → Редактировать.
              </p>
            </section>

            <div className="flex flex-col gap-2">
              <Button
                variant="solid"
                type="button"
                onClick={() => void submitBoard(summary, settings)}
                disabled={submitting}
              >
                {submitting ? 'Создаём…' : 'Создать доску'}
              </Button>
              <Button
                variant="outline"
                type="button"
                onClick={() => {
                  setError(null);
                  setStep('form');
                }}
                disabled={submitting}
              >
                Назад
              </Button>
            </div>
          </>
        )}
      </div>
    </main>
  );
}
