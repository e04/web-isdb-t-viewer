import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CaptionOverlay } from '../media/captions';
import {
  attachWebCodecsPlayer,
  isWebCodecsSupported,
  type AudioChannelMode,
  type WebCodecsPlayerHandle,
  type WebCodecsPlayerState,
} from '../media/webcodecs-player';
import type { LiveTransport } from '../media/live-transport.js';
import {
  AspectRatio,
  Box,
  Button,
  Center,
  Group,
  Paper,
  Select,
  Slider,
  Text,
} from '@mantine/core';

const INITIAL_STATE: WebCodecsPlayerState = {
  paused: false,
  muted: false,
  volume: 1,
  audioLocked: false,
  hasVideo: false,
  videoWidth: 0,
  videoHeight: 0,
  decoderRecoveries: 0,
  audioChannelMode: 'auto',
  isDualMono: false,
  audioChannels: 0,
  audioTracks: [],
  activeAudioPid: null,
};

const CAPTION_STORAGE_KEY = 'web-isdb-t-viewer:captions';
const streamIds = new WeakMap<LiveTransport, number>();
let nextStreamId = 1;

function getStreamKey(stream: LiveTransport | null): number {
  if (!stream) return 0;
  let id = streamIds.get(stream);
  if (id === undefined) {
    id = nextStreamId++;
    streamIds.set(stream, id);
  }
  return id;
}

function loadCaptionEnabled(): boolean {
  try {
    const saved = window.localStorage.getItem(CAPTION_STORAGE_KEY);
    return saved === null ? true : saved === '1';
  } catch {
    return true;
  }
}

export function VideoPlayer({
  stream,
  reportError,
}: {
  stream: LiveTransport | null;
  reportError: (message: string) => void;
}) {
  const supported = isWebCodecsSupported();
  const [playerState, setPlayerState] = useState<WebCodecsPlayerState>(INITIAL_STATE);
  const [captionEnabled, setCaptionEnabled] = useState<boolean>(loadCaptionEnabled);

  const containerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const handleRef = useRef<WebCodecsPlayerHandle | null>(null);
  const captionRef = useRef<CaptionOverlay | null>(null);
  const audioSettings = useRef(INITIAL_STATE);
  const captionEnabledRef = useRef(captionEnabled);
  // Each stream gets a fresh <canvas> so transferControlToOffscreen() can run cleanly.
  const canvasKey = getStreamKey(stream);

  useEffect(() => {
    captionEnabledRef.current = captionEnabled;
    captionRef.current?.setEnabled(captionEnabled);
    try {
      window.localStorage.setItem(CAPTION_STORAGE_KEY, captionEnabled ? '1' : '0');
    } catch {
      // Ignore storage errors (e.g. private browsing).
    }
  }, [captionEnabled]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!stream) {
      const ctx = canvas.getContext('2d');
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
      handleRef.current = null;
      captionRef.current?.destroy();
      captionRef.current = null;
      return;
    }

    let overlay: CaptionOverlay | null = null;
    try {
      const handle = attachWebCodecsPlayer(canvas, stream, {
        report: reportError,
        initialVolume: audioSettings.current.volume,
        initialMuted: audioSettings.current.muted,
        initialAudioChannelMode: audioSettings.current.audioChannelMode,
        onStateChange: (state) => {
          audioSettings.current = state;
          setPlayerState(state);
        },
        onCaption: (packet) => {
          captionRef.current?.push(
            packet.kind,
            packet.oneSeg,
            packet.data,
            packet.ptsUs / 1_000_000,
            packet.dtsUs / 1_000_000,
          );
        },
        onCaptionReset: () => {
          captionRef.current?.reset();
        },
      });
      handleRef.current = handle;
      if (stageRef.current) {
        overlay = new CaptionOverlay(stageRef.current, () => handleRef.current?.getMediaTimeSec());
        overlay.setEnabled(captionEnabledRef.current);
        captionRef.current = overlay;
      }
      return () => {
        if (captionRef.current === overlay) captionRef.current = null;
        overlay?.destroy();
        handleRef.current = null;
        handle.dispose();
      };
    } catch (error) {
      overlay?.destroy();
      queueMicrotask(() => reportError(error instanceof Error ? error.message : String(error)));
    }
  }, [stream, reportError]);

  const toggleCaptions = useCallback(() => {
    setCaptionEnabled((prev) => !prev);
  }, []);

  const togglePause = useCallback(() => {
    handleRef.current?.setPaused(!playerState.paused);
  }, [playerState.paused]);

  const toggleMute = useCallback(() => {
    handleRef.current?.setMuted(!playerState.muted);
  }, [playerState.muted]);

  const handleVolumeChange = useCallback((value: number) => {
    handleRef.current?.setVolume(value);
  }, []);

  const handleAudioChannelModeChange = useCallback((value: string | null) => {
    if (value === 'auto' || value === 'main' || value === 'sub' || value === 'stereo') {
      handleRef.current?.setAudioChannelMode(value satisfies AudioChannelMode);
    }
  }, []);

  const handleAudioTrackChange = useCallback((value: string | null) => {
    if (!value) return;
    const pid = Number(value);
    if (Number.isFinite(pid)) {
      handleRef.current?.setAudioTrack(pid);
    }
  }, []);

  const audioChannelOptions = useMemo(
    () => [
      { value: 'auto', label: playerState.isDualMono ? 'Auto (Main)' : 'Auto (Stereo)' },
      { value: 'main', label: 'Main (L)' },
      { value: 'sub', label: 'Sub (R)' },
      { value: 'stereo', label: 'Both (L+R)' },
    ],
    [playerState.isDualMono],
  );

  const audioTrackOptions = useMemo(
    () =>
      playerState.audioTracks.map((track, index) => ({
        value: String(track.pid),
        label: track.language ? `Audio ${index + 1} (${track.language})` : `Audio ${index + 1}`,
      })),
    [playerState.audioTracks],
  );

  const handleResumeAudio = useCallback(() => {
    void handleRef.current?.resumeAudio();
  }, []);

  const handleFullscreen = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void el.requestFullscreen?.().catch(() => {});
    }
  }, []);

  return (
    <Paper withBorder style={{ overflow: 'hidden' }}>
      <Box ref={containerRef} bg="black">
        <AspectRatio ratio={16 / 9} bg="black" pos="relative">
          <Box ref={stageRef} pos="relative" w="100%" h="100%">
            <Box
              key={canvasKey}
              component="canvas"
              ref={canvasRef}
              w="100%"
              h="100%"
              style={{
                display: 'block',
                objectFit: 'contain',
                visibility: stream ? 'visible' : 'hidden',
              }}
              aria-label="Television playback"
            />
          </Box>
          {!supported && (
            <Center pos="absolute" inset={0} c="white" style={{ pointerEvents: 'none' }}>
              <Text size="sm">WebCodecs API is not supported in this browser</Text>
            </Center>
          )}
          {supported && !stream && (
            <Center pos="absolute" inset={0} c="white" style={{ pointerEvents: 'none' }}>
              <Text size="sm">No signal</Text>
            </Center>
          )}
          {supported && stream && !playerState.hasVideo && (
            <Center pos="absolute" inset={0} c="white" style={{ pointerEvents: 'none' }}>
              <Text size="sm">Buffering…</Text>
            </Center>
          )}
          {supported && stream && playerState.audioLocked && (
            <Box pos="absolute" top={12} right={12}>
              <Button size="xs" variant="filled" color="dark" onClick={handleResumeAudio}>
                Enable audio
              </Button>
            </Box>
          )}
        </AspectRatio>
      </Box>
      {supported && stream && (
        <Group justify="space-between" align="center" px="sm" py="xs" gap="sm" wrap="wrap">
          <Group gap="xs" align="center">
            <Button size="xs" variant="default" onClick={togglePause}>
              {playerState.paused ? 'Play' : 'Pause'}
            </Button>
            <Button size="xs" w={80} variant="default" onClick={toggleMute}>
              {playerState.muted ? 'Unmute' : 'Mute'}
            </Button>
            <Slider
              w={72}
              size="xs"
              min={0}
              max={1}
              step={0.05}
              value={playerState.muted ? 0 : playerState.volume}
              onChange={handleVolumeChange}
              aria-label="Volume"
            />
            <Select
              size="xs"
              w={128}
              data={audioChannelOptions}
              value={playerState.audioChannelMode}
              onChange={handleAudioChannelModeChange}
              allowDeselect={false}
              aria-label="Audio channel"
            />
            {audioTrackOptions.length > 1 && playerState.activeAudioPid !== null && (
              <Select
                size="xs"
                w={124}
                data={audioTrackOptions}
                value={String(playerState.activeAudioPid)}
                onChange={handleAudioTrackChange}
                allowDeselect={false}
                aria-label="Audio track"
              />
            )}
            <Button
              size="xs"
              variant={captionEnabled ? 'filled' : 'default'}
              aria-pressed={captionEnabled}
              onClick={toggleCaptions}
            >
              Captions
            </Button>
            <Button size="xs" variant="default" onClick={handleFullscreen}>
              Fullscreen
            </Button>
          </Group>
          {playerState.decoderRecoveries > 0 && (
            <Text size="xs" c="dimmed" ff="monospace">
              Decoder recoveries: {playerState.decoderRecoveries}
            </Text>
          )}
        </Group>
      )}
    </Paper>
  );
}
