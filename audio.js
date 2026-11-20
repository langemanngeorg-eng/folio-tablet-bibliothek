/**
 * Synthesizes a subtle, natural paper page-flip sound via Web Audio API.
 * Zero external audio files required; unlocks smoothly on user interaction.
 */
window.FolioAudio = (() => {
  let ctx = null;
  let enabled = localStorage.getItem("folio_sound_enabled") !== "false";

  function getContext() {
    if (!ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      ctx = new AudioCtx();
    }
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  function playPageFlip(isHardCover = false) {
    if (!enabled) return;
    const audioCtx = getContext();
    if (!audioCtx) return;

    const now = audioCtx.currentTime;
    const duration = isHardCover ? 0.24 : 0.32;
    const sampleCount = Math.floor(audioCtx.sampleRate * duration);
    const buffer = audioCtx.createBuffer(1, sampleCount, audioCtx.sampleRate);
    const data = buffer.getChannelData(0);

    // Shaped filtered noise resembling soft paper sliding and settling
    let lastOut = 0;
    for (let i = 0; i < sampleCount; i++) {
      const t = i / sampleCount;
      const white = Math.random() * 2 - 1;
      // Gentle pink-ish smoothing
      lastOut = (lastOut + 0.18 * white) / 1.18;
      // Envelope: quick brush-in, soft peak around 38%, smooth decay
      let env;
      if (isHardCover) {
        env = Math.pow(Math.sin(Math.PI * t), 1.4) * (1 - 0.35 * t);
      } else {
        const attack = Math.min(1, t / 0.16);
        const swell = Math.sin(Math.PI * Math.pow(t, 0.78));
        const settle = t > 0.72 ? 1 + 0.28 * Math.sin(((t - 0.72) / 0.28) * Math.PI) : 1;
        env = attack * swell * settle;
      }
      data[i] = lastOut * env * (isHardCover ? 0.34 : 0.28);
    }

    const source = audioCtx.createBufferSource();
    source.buffer = buffer;

    const bandpass = audioCtx.createBiquadFilter();
    bandpass.type = "bandpass";
    bandpass.frequency.setValueAtTime(isHardCover ? 650 : 1250, now);
    bandpass.frequency.exponentialRampToValueAtTime(isHardCover ? 320 : 2100, now + duration * 0.45);
    bandpass.frequency.exponentialRampToValueAtTime(isHardCover ? 220 : 780, now + duration);
    bandpass.Q.value = isHardCover ? 0.9 : 1.15;

    const highshelf = audioCtx.createBiquadFilter();
    highshelf.type = "highshelf";
    highshelf.frequency.value = 3400;
    highshelf.gain.value = -8;

    const gain = audioCtx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.42, now + 0.04);
    gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

    source.connect(bandpass);
    bandpass.connect(highshelf);
    highshelf.connect(gain);
    gain.connect(audioCtx.destination);

    source.start(now);
    source.stop(now + duration + 0.02);
  }

  return {
    playPageFlip,
    isEnabled() {
      return enabled;
    },
    setEnabled(val) {
      enabled = Boolean(val);
      localStorage.setItem("folio_sound_enabled", String(enabled));
      return enabled;
    },
    toggle() {
      return this.setEnabled(!enabled);
    },
  };
})();
