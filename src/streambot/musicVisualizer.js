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
function musicVisualizerFilter({ width, height, fps, reactive = false, palette = ['91ffdf', 'be91ff'] }) {
  const column = Math.max(2, Math.round(width * 800 / 1920 / 64));
  const barWidth = column * 64;
  const barHeight = 2 * Math.max(2, Math.round(height * 0.085));
  const x = Math.max(0, Math.round(width * 496 / 1920 - barWidth / 2));
  const y = Math.round(height * 0.87) - barHeight;
  const rate = Math.max(1, Math.round(fps));
  const gap = Math.max(1, Math.round(column * 0.25));
  return (reactive ? '' : `[1:a]${spectrumFilter(barHeight, rate)}[spectrum];`) +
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

// Collapse bar heights to one scanline. geq's registers persist between frames.
// One row keeps the moving averages on one slice even on multithreaded encoders.
// Output pixels: bass, mids, highs, time since kick, time since drop, build.
function energyFilter(rate) {
  const mean = (first, last) => '(' + Array.from({ length: last - first }, (_, i) => 'p(' + (i + first) + ',0)').join('+') + ')/' + (last - first);
  const bass = mean(0, 5), mid = mean(8, 19), high = mean(23, 32);
  const update = [
    `st(0,${bass})`, `st(1,${mid})`, `st(2,${high})`,
    // Short attacks launch a wave. Reserve the larger wave for a bass return
    // following a sustained mid/high passage; lock it out for three seconds.
    `st(7,if(gt(ld(0),max(15,ld(4)*1.21+4))*gt(ld(7),0.29),0,ld(7)+1/${rate}))`,
    'st(7,if(eq(N,0),10,ld(7)))',
    `st(8,if(eq(ld(7),0)*gt(ld(6),0.55)*gt(ld(8),3)*gt(ld(0),ld(5)*1.18+6),0,if(eq(N,0),10,ld(8)+1/${rate})))`,
    `st(6,clip(ld(6)+if(gt(ld(1)+ld(2),28)*lt(ld(0),ld(1)+ld(2)),0.65,-1.1)/${rate},0,1))`,
    'st(4,ld(4)*0.73+ld(0)*0.27)', 'st(5,ld(5)*0.97+ld(0)*0.03)'
  ].join(';');
  const values = ['ld(0)*2.3', 'ld(1)*2.8', 'ld(2)*3.3', 'ld(7)*310', 'ld(8)*170', 'ld(6)*255'];
  const select = values.reduceRight((rest, value, i) => `if(eq(X,${i}),${value},${rest})`, '0');
  return `format=gray,scale=32:1:flags=area,geq=lum='if(eq(X,0),${update});clip(${select},0,255)':i=nearest`;
}

function musicProgress({ width, height, durationSec, offsetSec = 0, isLive, palette, fps }) {
  const finite = !isLive && Number.isFinite(durationSec) && durationSec > 0;
  // Follow the cover's two 24px quarter circles at constant path speed.
  const scale = width / 1920;
  const radius = Math.round(24 * scale);
  const half = Math.max(1, Math.round(2 * scale));
  const straight = 2 * Math.round(376 * scale);
  const arc = Math.PI * radius / 2;
  const length = straight + 2 * arc;
  const inset = radius + half + 2;
  const w = straight + 2 * inset;
  const h = 2 * Math.ceil((inset + half + 2) / 2);
  const x = Math.round(120 * scale) - inset, y = Math.round(height * 567 / 1080) - half - 2;
  const offset = Number.isFinite(offsetSec) ? Math.max(0, offsetSec) : 0;
  const pos = finite ? `min(1,(t+${offset})/${durationSec})` : 'mod(t/5,1)';
  const distance = `(${length}*${pos}-${arc})`;
  const angle = `(${distance}-clip(${distance},0,${straight}))/${radius}`;
  const headX = `${inset}+clip(${distance},0,${straight})+${radius}*sin(${angle})`;
  const headY = `${half + 2}+${radius}*cos(${angle})`;
  // Cache the antialiased rim and rounded end caps. Animate only its opacity.
  const rim = `st(0,max(0,abs(X-W/2)-${straight / 2}));st(1,Y-${half + 2});` +
    `st(2,if(lt(ld(1),0),hypot(ld(0)-${radius},ld(1)),abs(hypot(ld(0),ld(1))-${radius})));` +
    `255*clip(${half + 0.5}-ld(2),0,1)`;
  const opacity = finite ? 'if(gte(ld(0),0),0.93,0.24)' : '0.24';
  // geq uses T for seconds. Evaluate the curved position once per scanline.
  const maskHead = headX.replaceAll(/\bt\b/g, 'T');
  const mask = `if(eq(X,0),st(1,clip(${maskHead},${inset - radius},${w - inset + radius})));` +
    `st(0,ld(1)-clip(X,${inset - radius},${w - inset + radius}));` +
    `p(X,Y)*if(between(ld(0),0,${80 * scale}),1,${opacity})`;

  const size = Math.max(10, Math.round(height * 21 / 1080));
  const text = (value, at) => `,drawtext=font=Sans:fontsize=${size}:fontcolor=white@0.86:x=${at}:y=${Math.round(height * 614 / 1080)}:text='${value}'`;
  const elapsed = finite ? `min(t+${offset}\\,${durationSec})` : `(t+${offset})`;
  const stamp = finite ? `${Math.floor(durationSec / 60)}\\:${String(Math.floor(durationSec % 60)).padStart(2, '0')}` : isLive ? 'LIVE' : '';
  const clock = `%{eif\\:floor(${elapsed}/60)\\:d}\\:%{eif\\:mod(floor(${elapsed})\\,60)\\:d\\:2}`;
  const right = Math.round(width * 896 / 1920);
  return `gradients=s=${w}x${h}:r=${fps}:c0=0x${palette[0]}:c1=0x${palette[1]}:x0=0:y0=0:x1=${w - 1}:y1=0:speed=0,format=yuv420p[ink];` +
    `color=black:s=${w}x${h}:r=${fps},format=gray,geq=lum='${rim}',loop=loop=-1:size=1:start=0,setpts=N/(${fps}*TB),` +
    `geq=lum='${mask}':i=nearest[mask];` +
    `[ink][mask]alphamerge[rail];[visual][rail]overlay=${x}:${y}:shortest=1[track];` +
    `color=white:s=36x36:r=${fps},format=yuva420p,geq=lum=235:cb=128:cr=128:` +
    `a='min(255,340*exp(-((X-18)^2+(Y-18)^2)/${48 * scale * scale}))',` +
    `loop=loop=-1:size=1:start=0,setpts=N/(${fps}*TB)[tip];` +
    `[track][tip]overlay=x='${x}-18+${headX}':y='${y}-18+${headY}':shortest=1` +
    text(clock, right - size * 7 + '-tw') + (stamp ? text(stamp, right + '-tw') : '') + '[stage];';
}

function musicSceneFilter(art, options) {
  const { width, height, fps, standby } = options;
  const { palette, effects } = art;
  const { reactiveSky, skyFilter } = require('./musicSky');
  const active = art.visualizer && !standby;
  const reactive = Boolean(active && art.sky && effects);
  let graph = `movie=${art.file}:dec_threads=1[art];`;
  if (reactive) {
    const barHeight = 2 * Math.max(2, Math.round(height * 0.085));
    graph += `[1:a]${spectrumFilter(barHeight, fps)},split[spectrum][analysis];[analysis]${energyFilter(fps)}[energy];` +
      reactiveSky(art.sky, { width, height, fps, palette, effects });
  } else if (art.sky?.bursts) graph += skyFilter(art.sky, width, height, fps);
  graph += (reactive || art.sky?.bursts ? '[backdrop]' : '[canvas]') + '[art]overlay=0:0:eof_action=repeat';
  if (!active) return graph + '[stage];';
  if (art.dissolve) {
    graph += `[next];movie=${art.dissolve}:dec_threads=1,untile=layout=1x16,settb=AVTB,setpts=N/(20*TB),` +
      `scale=${Math.round(width * 800 / 1920)}:${Math.round(height * 450 / 1080)}[fragments];` +
      `[next][fragments]overlay=${Math.round(width / 20)}:${Math.round(height * 141 / 1080)}:eof_action=pass:repeatlast=0`;
  }
  return graph + '[base];' + musicVisualizerFilter({ width, height, fps, palette, reactive }) +
    musicProgress({ ...options, palette });
}

module.exports = { musicVisualizerFilter, spectrumFilter, energyFilter, musicSceneFilter };
