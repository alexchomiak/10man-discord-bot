'use strict';

// Keep eight low bands separate (~0–330 Hz at 48 kHz). Pool each group
// of five higher bands by taking the union of their white bar masks.
// A small temporal blend softens decay without averaging away the attack.
function spectrumFilter(height, rate) {
  return 'aresample=48000,volume=1.35,' +
    `showfreqs=s=128x${height}:r=${rate}:mode=bar:ascale=cbrt:fscale=log:` +
    'win_size=2048:overlap=0.75:averaging=1:colors=white,format=gray,split[lo][hi];' +
    '[lo]crop=8:ih:0:0[bass];' +
    "[hi]crop=120:ih:8:0,scale=24:ih:flags=area,lut=y='min(255,val*5)'[upper];" +
    "[bass][upper]hstack,drawbox=y=ih-1:w=iw:h=1:c=black:t=fill,tmix=frames=3:weights='1 2 6',format=gbrp";
}

// Keep the spectrum inside the left column, below both lines of track text.
// One FFT drives both banks and the short, softer reflection.
function musicVisualizerFilter({ width, height, fps, palette = ['91ffdf', 'be91ff'] }) {
  const column = Math.max(2, Math.round(width * 800 / 1920 / 64));
  const barWidth = column * 64;
  const barHeight = 2 * Math.max(2, Math.round(height * 0.085));
  const x = Math.max(0, Math.round(width * 496 / 1920 - barWidth / 2));
  const y = Math.round(height * 0.87) - barHeight;
  const rate = Math.max(1, Math.round(fps));
  const gap = Math.max(1, Math.round(column * 0.25));
  return `[1:a]${spectrumFilter(barHeight, rate)}[spectrum];` +
    `gradients=s=32x${barHeight}:r=${rate}:nb_colors=2:` +
    `c0=0x${palette[0]}:c1=0x${palette[1]}:x0=0:y0=0:x1=31:y1=0:speed=0[palette];` +
    '[spectrum][palette]blend=all_mode=multiply:shortest=1,split[left][right];' +
    '[left]hflip[mirrored];[mirrored][right]hstack=inputs=2,' +
    `scale=${barWidth}:${barHeight}:flags=neighbor,drawgrid=w=${column}:h=${barHeight}:t=${gap}:c=black,format=rgba,` +
    'colorkey=0x000000:0.08:0.05,split[bars][mirror];' +
    `[mirror]vflip,scale=${barWidth}:${Math.round(barHeight * 0.38)},colorchannelmixer=aa=0.24[reflection];` +
    // Avoid a frozen last spectrum when the audio ends before the background.
    `[base][bars]overlay=${x}:${y}:shortest=0:eof_action=pass:repeatlast=0[lit];` +
    `[lit][reflection]overlay=${x}:${y + barHeight}:shortest=0:eof_action=pass:repeatlast=0[visual];`;
}

module.exports = { musicVisualizerFilter, spectrumFilter };
