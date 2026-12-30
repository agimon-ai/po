const rate = 16000;
const duration = 48;
const ambientLevel = 0.2;

interface ListenerView {
  scale: number;
  ox: number;
  oy: number;
  sin: number;
  cos: number;
  fires?: readonly { x: number; z: number }[];
}

// Unproject the visible camera centre onto the ground. Depth is drawn at half scale.
export function campProximity(view: ListenerView, centerX: number, centerY: number) {
  const horizontal = (centerX - view.ox) / view.scale;
  const depth = (2 * (centerY - view.oy)) / view.scale;
  const x = horizontal * view.cos + depth * view.sin;
  const z = depth * view.cos - horizontal * view.sin;
  // The single-camp renderer places its default fire at the origin.
  let distance = view.fires?.length ? Infinity : Math.hypot(x, z);
  for (const fire of view.fires ?? []) distance = Math.min(distance, Math.hypot(x - fire.x, z - fire.z));
  // Full warmth in the inner circle, wilderness before the next 34-unit clearing.
  const near = Math.max(0, Math.min(1, (15 - distance) / 10));
  return near * near * (3 - 2 * near);
}

// Offset the two loop lengths so their quiet moments rarely coincide.
function campFire(ctx: AudioContext) {
  const buffer = ctx.createBuffer(1, rate * 19, rate);
  const samples = buffer.getChannelData(0);
  let air = 0,
    flame = 0,
    slow = 0,
    ember = 0,
    glow = 0;
  for (let i = 0; i < samples.length; i++) {
    air += 0.32 * (Math.random() * 2 - 1 - air);
    flame += 0.085 * (air - flame);
    slow += 0.036 * (flame - slow);
    // Taper both ends of each ember rather than adding a sharp impulse.
    ember = Math.random() < 1.6 / rate ? 0.04 + Math.random() * 0.065 : ember * 0.9988;
    glow += 0.009 * (ember - glow);
    const fade = Math.min(1, i / (rate * 0.25), (samples.length - i - 1) / (rate * 0.25));
    samples[i] = fade * ((flame - slow) * 0.22 + (air - flame) * glow);
  }
  return buffer;
}

// Render on opt-in. No timers, network requests or per-frame synthesis.
export function campAmbience(ctx: AudioContext) {
  const buffer = ctx.createBuffer(2, rate * duration, rate);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  for (const channel of [left, right]) {
    // Two low passes take the hiss out of the leaves. Remove sub-bass rumble too.
    let air = 0,
      leaves = 0,
      rumble = 0;
    const offset = Math.random() * Math.PI * 2;
    let breeze = 0;
    for (let i = 0; i < channel.length; i++) {
      if (i % 64 === 0) {
        const t = i / rate;
        breeze = 0.054 + 0.017 * Math.sin(0.47 * t + offset) + 0.009 * Math.sin(1.11 * t);
      }
      const noise = Math.random() * 2 - 1;
      air += 0.16 * (noise - air);
      leaves += 0.12 * (air - leaves);
      rumble += 0.039 * (leaves - rumble);
      channel[i] = (leaves - rumble) * breeze;
    }
  }

  // Ease into silence at the seam, with a longer fade when first enabled.
  for (const channel of [left, right]) {
    for (let i = 0; i < rate; i++) {
      const fade = Math.sin((Math.PI * i) / (2 * rate)) ** 2;
      channel[i] *= fade;
      channel[channel.length - 1 - i] *= fade;
    }
  }
  return buffer;
}

// Render a short phrase, not a looping chorus. Each caller stays in one place
// in the stereo field, with slight changes in pitch and spacing between notes.
function wildlifePhrase(context: AudioContext, cricket: boolean) {
  const buffer = context.createBuffer(2, rate * 1.5, rate);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  const pan = 0.18 + 0.64 * Math.random();
  const pitch = cricket ? 3150 + Math.random() * 530 : 1100 + Math.random() * 700;
  const volume = (cricket ? 0.008 : 0.019) * (0.7 + 0.3 * Math.random());
  const count = (cricket ? 2 : 1) + Math.floor(Math.random() * 3);
  let start = 0;
  for (let n = 0; n < count; n++) {
    const hz = pitch * (1 + (Math.random() - 0.5) * (cricket ? 0.012 : 0.24));
    const length = Math.round(rate * (cricket ? 0.1 : 0.12 + Math.random() * 0.1));
    let phase = 0;
    for (let i = 0; i < length; i++) {
      const u = i / length;
      const arch = Math.sin(Math.PI * u);
      // Four tapered pulses for a cricket, a rising then falling whistle for a bird.
      const pulse = cricket ? Math.sin(4 * Math.PI * u) ** 2 : 1;
      const sweep = cricket ? 1 : 1 + 0.2 * arch - 0.15 * u;
      phase += (2 * Math.PI * hz * sweep) / rate;
      const sample = volume * arch * arch * pulse * Math.sin(phase);
      left[start + i] += sample * (1 - pan);
      right[start + i] += sample * pan;
    }
    start += length + Math.round(rate * (0.06 + Math.random() * 0.14));
  }
  return buffer;
}

export function openCampAudio() {
  const context = new AudioContext();
  async function release() {
    try {
      await context.close();
    } catch (closeError) {
      // A closed or suspended context is already silent. Otherwise stop audio processing.
      if (context.state === 'closed' || context.state === 'suspended') return;
      try {
        await context.suspend();
      } catch (suspendError) {
        globalThis.reportError(new AggregateError([closeError, suspendError], 'Could not stop Outback audio'));
      }
    }
  }
  try {
    const ambience = context.createGain();
    ambience.gain.value = 0;
    ambience.connect(context.destination);
    function layer(buffer: AudioBuffer, initial: number) {
      const gain = context.createGain();
      gain.gain.value = initial;
      gain.connect(ambience);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      source.connect(gain);
      return { source, gain };
    }
    const wild = layer(campAmbience(context), 1);
    const fire = layer(campFire(context), 0);
    const layers = [wild, fire];
    for (const { source } of layers) source.start();
    const level = (value: number, seconds = 0.55) => ambience.gain.setTargetAtTime(value, context.currentTime, seconds);
    level(ambientLevel, 1.2);
    // The audio clock pauses with the tab or microphone. Never queue a backlog.
    let wildlife: AudioBufferSourceNode | undefined;
    function scheduleCall(cricket: boolean, delay: number) {
      const source = context.createBufferSource();
      source.buffer = wildlifePhrase(context, cricket);
      source.connect(wild.gain);
      source.onended = () => {
        if (source !== wildlife) return;
        source.disconnect();
        scheduleCall(!cricket, 2 + Math.random() * 5);
      };
      wildlife = source;
      source.start(context.currentTime + delay);
    }
    scheduleCall(Math.random() < 0.5, 2 + Math.random() * 2);
    let voice: AudioBufferSourceNode | undefined;
    function stop() {
      if (!voice) return;
      voice.onended = null;
      voice.stop();
      voice.disconnect();
      voice = undefined;
      level(ambientLevel);
    }
    return {
      setProximity: (near: number) => {
        const now = context.currentTime;
        // Keep a little air around the fire. Move gain only, never restart either loop.
        wild.gain.gain.setTargetAtTime(1 - 0.72 * near, now, 0.42);
        fire.gain.gain.setTargetAtTime(near, now, 0.42);
      },
      async audible(on: boolean) {
        if (on) await context.resume();
        else {
          stop();
          await context.suspend();
        }
      },
      async play(blob: Blob, signal: AbortSignal, ended: () => void) {
        if (signal.aborted || context.state !== 'running') return false;
        const buffer = await context.decodeAudioData(await blob.arrayBuffer());
        if (signal.aborted || context.state !== 'running') return false;
        stop();
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        source.onended = () => {
          if (source !== voice) return;
          source.disconnect();
          voice = undefined;
          level(ambientLevel);
          ended();
        };
        source.start();
        voice = source;
        level(ambientLevel * 0.2, 0.09);
        return true;
      },
      stop,
      close() {
        stop();
        if (wildlife) {
          wildlife.onended = null;
          wildlife.stop();
          wildlife.disconnect();
          wildlife = undefined;
        }
        for (const { source, gain } of layers) {
          source.stop();
          source.disconnect();
          gain.disconnect();
        }
        ambience.disconnect();
        void release();
      },
    };
  } catch (error) {
    void release();
    throw error;
  }
}
