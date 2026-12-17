// A four-second window, evaluated on the device. Input units are ms and m/s².
(function () {
  'use strict';
  const axes = ['x', 'y', 'z'];
  const size = 200;
  const step = 20;
  const unknown = reason => ({ status: 'unknown', reason });

  function analyze(samples) {
    if (samples.length < 2) return unknown('Need four seconds of samples.');
    let maxGap = 0;
    for (let i = 0; i < samples.length; i++) {
      if (!['t', ...axes].every(k => Number.isFinite(samples[i]?.[k]))) {
        return unknown('Missing timestamp or axis.');
      }
      if (i) {
        const gap = samples[i].t - samples[i - 1].t;
        if (gap <= 0) return unknown('Timestamps must increase.');
        maxGap = Math.max(maxGap, gap);
      }
    }
    const elapsed = samples.at(-1).t - samples[0].t;
    if (elapsed < 4000) return unknown('Need four seconds of samples.');
    const rate = (samples.length - 1) * 1000 / elapsed;
    if (rate < 45 || maxGap > 60) return unknown('Slow or interrupted sensor stream.');

    // Linear interpolation for display. Frequencies above the sampling limit
    // may alias. This is a diagnostic plot, not a calibrated measurement.
    const channels = axes.map(k => {
      let j = 1;
      return Array.from({ length: size }, (_, i) => {
        const t = samples.at(-1).t - 4000 + i * step;
        while (samples[j].t < t) j++;
        const a = samples[j - 1], b = samples[j];
        return a[k] + (b[k] - a[k]) * ((t - a.t) / (b.t - a.t));
      });
    });

    // Sum axis powers, not the spectrum of vector length (which can double a tone).
    const spectrum = Array.from({length: 79}, (_, i) => ({hz: (i + 2) / 4, power: 0}));
    let variance = 0;
    for (const channel of channels) {
      const mean = channel.reduce((s, v) => s + v, 0) / size;
      const windowed = channel.map((v, i) => {
        variance += (v - mean) ** 2 / size;
        return (v - mean) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1)));
      });
      for (const bin of spectrum) {
        let re = 0, im = 0;
        for (let i = 0; i < size; i++) {
          const phase = 2 * Math.PI * bin.hz * i / 50;
          re += windowed[i] * Math.cos(phase);
          im -= windowed[i] * Math.sin(phase);
        }
        bin.power += re * re + im * im;
      }
    }
    const total = spectrum.reduce((s, b) => s + b.power, 0);
    if (total < 1e-8) return unknown('No measurable variation.');
    const peak = spectrum.reduce((a, b) => a.power > b.power ? a : b);
    const share = spectrum.filter(b => b.hz >= 4 && b.hz <= 12)
      .reduce((s, b) => s + b.power, 0) / total;
    return { status: 'ok', peak: peak.hz, share, spectrum, rate, maxGap, rms: Math.sqrt(variance) };
  }

  function tone(hz) {
    return Array.from({ length: 201 }, (_, i) => ({
      t: i * step, x: Math.sin(2 * Math.PI * hz * i / 50), y: 0, z: 0
    }));
  }
  const api = { analyze, tone };
  if (typeof module !== 'undefined') module.exports = api;
  else window.motionLab = api;
})();
