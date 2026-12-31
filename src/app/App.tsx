import { useEffect, useRef } from 'react';
import {
  Alert,
  Box,
  Button,
  Container,
  Grid,
  Group,
  Paper,
  Select,
  SimpleGrid,
  Stack,
  Text,
} from '@mantine/core';
import { useReceiver } from './useReceiver';
import { SignalPlot } from '../components/SignalPlot';
import { ProgramInformation } from '../components/ProgramInformation';
import { VideoPlayer } from '../components/VideoPlayer';
const format = (value: number | null | undefined, unit = '', decimals = 1) =>
  value != null && Number.isFinite(value) ? `${value.toFixed(decimals)}${unit}` : '—';
function App() {
  const {
    state,
    channel,
    gain,
    channelOptions,
    gainOptions,
    supported,
    reportPlaybackError,
    recoverPlayback,
    connect,
    stop,
    changeChannel,
    changeGain,
  } = useReceiver();
  const logs = useRef<HTMLPreElement>(null);
  const followLogs = useRef(true);
  useEffect(() => {
    if (logs.current && followLogs.current) logs.current.scrollTop = logs.current.scrollHeight;
  }, [state.logs]);
  const actionDisabled = state.busy || state.running;
  const metrics = state.result?.metrics,
    transport = state.transport;
  const entries = [
    ['Decode time', format(state.decodeMs / 1000, ' s', 2)],
    ['Dropped windows', String(state.dropped)],
    ['Playback recoveries', String(state.recoveries)],
    ['MER', format(metrics?.merDb, ' dB')],
    ['EVM', format(metrics?.evmPercent, '%')],
    ['Active gain', format(state.activeGain, ' dB')],
    ['Clock drift', format(metrics?.clockPpm, ' ppm')],
    ['Carrier offset', format(metrics?.totalCfoHz, ' Hz')],
    ['ADC clipping', format(metrics?.clippedPercent, '%', 3)],
    ['CP correlation', format(metrics?.cpCorrelation, '', 3)],
    ['Pilot coherence', format(metrics?.pilotCoherence, '', 3)],
    ['Guard interval', metrics?.guardRatio || '—'],
    ['Symbols', metrics?.symbols.toLocaleString() || '—'],
    ['RS packets', transport?.validPackets?.toLocaleString() ?? '—'],
    ['RS failures', transport?.failedPackets?.toLocaleString() ?? '—'],
    [
      'TMCC source',
      transport?.tmccCached
        ? 'Cached'
        : transport?.tmccCombined
          ? 'Combined'
          : transport?.tmccFrames
            ? 'Live'
            : '—',
    ],
    ['TMCC corrected frames', transport?.tmccCorrected?.toLocaleString() ?? '—'],
    ['TMCC frames', transport?.tmccFrames?.toLocaleString() ?? '—'],
    ['TMCC sync candidates', transport?.tmccCandidates?.toLocaleString() ?? '—'],
    ['TMCC parity failures', transport?.tmccParityFailures?.toLocaleString() ?? '—'],
    ['TMCC invalid fields', transport?.tmccInvalidFields?.toLocaleString() ?? '—'],
    [
      'Code rate',
      transport?.parameters
        ? ['1/2', '2/3', '3/4', '5/6', '7/8'][transport.parameters.rateIndex]
        : '—',
    ],
  ];
  return (
    <Container fluid mih="100dvh" px={{ base: 'xs', sm: 'md' }} py="sm">
      <Stack maw={1440} mih="calc(100dvh - var(--mantine-spacing-md))" mx="auto" gap="md">
        {!supported && (
          <Alert title="WebUSB unavailable">Use Chrome or Edge over HTTPS or localhost.</Alert>
        )}
        <Paper withBorder p="md">
          <Group align="end" gap="sm">
            <Select
              label="Physical channel"
              labelProps={{ mb: 'xs' }}
              data={channelOptions}
              value={channel}
              onChange={changeChannel}
              searchable
              allowDeselect={false}
              flex={1}
              miw={{ base: '100%', xs: 220 }}
            />
            <Select
              label="Tuner gain"
              labelProps={{ mb: 'xs' }}
              data={gainOptions}
              value={gain}
              onChange={changeGain}
              allowDeselect={false}
              w={140}
            />
            {state.connected && (
              <Button color="dark" variant="white" onClick={stop}>
                Disconnect
              </Button>
            )}
            {!state.connected && (
              <Button
                color="dark"
                variant="white"
                disabled={!supported || actionDisabled}
                onClick={connect}
                loading={state.busy && state.status === 'Connecting'}
              >
                Connect RTL-SDR
              </Button>
            )}
          </Group>
        </Paper>
        {state.playbackError && (
          <Alert color="red" title="Playback stopped">
            {state.playbackError}
          </Alert>
        )}
        <Grid gutter="md">
          <Grid.Col span={{ base: 12, md: 8 }}>
            <Stack gap="md">
              <VideoPlayer
                stream={state.stream}
                reportError={reportPlaybackError}
                recoverPlayback={recoverPlayback}
              />
              <ProgramInformation information={state.programInformation} running={state.running} />
              <Paper withBorder p="md">
                <SimpleGrid
                  component="dl"
                  cols={{ base: 3, sm: 4 }}
                  spacing="xs"
                  verticalSpacing="lg"
                  m={0}
                >
                  {entries.map(([label, value]) => (
                    <Box key={label}>
                      <Text component="dt" size="10px" c="dimmed" mb={5}>
                        {label}
                      </Text>
                      <Text
                        component="dd"
                        size="xs"
                        m={0}
                        ff="monospace"
                        style={{ fontVariantNumeric: 'tabular-nums' }}
                      >
                        {value}
                      </Text>
                    </Box>
                  ))}
                  <Box style={{ gridColumn: '1 / -1', minWidth: 0 }}>
                    <Text component="dt" size="10px" c="dimmed" mb={5}>
                      Status
                    </Text>
                    <Text component="dd" size="xs" m={0} style={{ overflowWrap: 'anywhere' }}>
                      {state.status}
                    </Text>
                  </Box>
                </SimpleGrid>
              </Paper>
            </Stack>
          </Grid.Col>
          <Grid.Col span={{ base: 12, md: 4 }}>
            <SimpleGrid cols={{ base: 1, xs: 2, md: 1 }} spacing="md">
              <Paper
                withBorder
                style={{ overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
              >
                <Group justify="space-between" p="sm">
                  <Text size="xs" c="dimmed">
                    I / Q
                  </Text>
                </Group>
                <SignalPlot result={state.result} />
              </Paper>
              <Paper
                withBorder
                style={{ overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
              >
                <Group justify="space-between" p="sm">
                  <Text size="xs" c="dimmed">
                    dBFS/Hz
                  </Text>
                </Group>
                <SignalPlot result={state.result} spectrum />
              </Paper>
            </SimpleGrid>
          </Grid.Col>
        </Grid>
        <Paper withBorder style={{ overflow: 'hidden' }}>
          <Box
            component="pre"
            ref={logs}
            tabIndex={0}
            aria-label="Receiver log"
            onScroll={(event) => {
              const log = event.currentTarget;
              followLogs.current = log.scrollHeight - log.scrollTop - log.clientHeight <= 1;
            }}
            m={0}
            h={148}
            p="sm"
            bg="dark.9"
            c="dimmed"
            fz={11}
            lh={1.8}
            style={{ overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
          >
            {state.logs.length
              ? state.logs.map((line, index) => (
                  <Text
                    component="span"
                    c={line.startsWith('[ERROR] ') ? 'red.5' : undefined}
                    inherit
                    key={`${index}-${line}`}
                  >
                    {line}
                    {'\n'}
                  </Text>
                ))
              : ''}
          </Box>
        </Paper>
      </Stack>
    </Container>
  );
}
export default App;
