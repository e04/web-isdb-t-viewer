export async function loadPcmWorkletModule(ctx: AudioContext): Promise<void> {
  await ctx.audioWorklet.addModule(new URL('./pcm-worklet-processor.js', import.meta.url));
}
