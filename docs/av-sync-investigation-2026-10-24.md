# Audio/video sync investigation — 2026-10-24

The controlled tests reproduced an audio lead during an injected video stall, but did **not** reproduce a persistent audio lead after recovery or a source append. They do not justify a fixed audio offset, a different video pacer, or a CNAME/MSID runtime change. Production streaming behavior is unchanged.

## Repeatable local experiment

`scripts/diagnose-av-sync.cjs` generates real 1920×1080/30fps H264 video at a nominal 4 Mbps and stereo Opus. White flashes and short sine clicks share a one-second cadence. The installed native RTP packetizers send to installed headless Chrome over localhost. The script detects decoded pixels and audio samples rather than inferring content timing from normalized packet PTS.

The script calls the actual `PersistentTrackFeeder.append` implementation, including its separate demux and fresh shared TimedTrack timeline for each source. Native packetizers and RTP counters survive appends. It uses the installed rolling bitrate calculator, adaptive video pacer, SR reporter and NACK chain. Live video-to-audio synchronization remains enabled. Only Discord account/handshake setup is replaced by a local native connection. The optional stall delays an actual video packet before the feeder receives it.

Video negotiates RTP extension 5 for playout delay, with native limits 0–100 ms. Audio retains the native 0–10 ms settings but does not negotiate that extension, matching the existing transport distinction. Chrome accepts this extension in the captured answer. Grouping and CNAME are independently configurable; the JSON report preserves relevant offer/answer lines.

Run with Node >=22.4 and existing Chrome, FFmpeg and npm dependencies:

```sh
node scripts/diagnose-av-sync.cjs --duration 8 --stall-ms 500 --append-count 2 --output /tmp/av-empty.json
node scripts/diagnose-av-sync.cjs --grouping shared --cname shared --duration 8 --stall-ms 500 --append-count 2 --output /tmp/av-shared.json
node scripts/diagnose-av-sync.cjs --grouping shared --cname empty --duration 8 --stall-ms 500 --append-count 2 --output /tmp/av-msid.json
```

The command uses no Discord credentials or production connections. The first source stalls before video frame 121; the second source starts without another injected stall. `--sync vod` selects the existing VOD append behavior. FFmpeg generation has a 30-second timeout; playback has a bounded deadline and aborts the feeder. Temporary fixtures are removed. Use `--help` for limits and an explicit Chrome executable override.

## Measured results

Environment: Node 22.23.2, installed Chrome 156.0.8078.47, native libdatachannel 0.24.5. Each row is one run; this is a controlled diagnostic comparison, not a statistical performance benchmark.

All three runs sent 480 video frames and 802 audio packets across two eight-second sources. There was no reported RTP packet loss. Negative `audio − video` means the estimated click presentation precedes the corresponding flash presentation.

| SDP grouping | CNAME | Decoded / dropped frames | Freezes | Stalled flash audio − video | Following flash audio − video |
| --- | --- | --- | --- | --- | --- |
| Absent | Empty | 475 / 5 | 2 | −444.1 ms | +61.1 ms |
| Shared MSID | Shared nonempty | 476 / 4 | 2 | −442.3 ms | +71.3 ms |
| Shared MSID | Empty | 476 / 4 | 2 | −421.2 ms | +62.1 ms |

The induced lead recovered by the next one-second pulse in all three runs. Changing CNAME/grouping did not remove it. The second-source pulses did not show a sustained audio lead: most measured differences were positive, with a minimum of −0.6 ms in the ungrouped run. Local timing estimates include device/graph/compositor uncertainty, so positive differences should not be interpreted as an accurately calibrated physical audio lag.

For both inputs the observed first audio PTS was 0 ms and first video PTS was 6.5104 ms. Each source advanced the persistent native audio RTP clock by 384,960 ticks (8,020 ms at 48 kHz) and video clock by 720,000 ticks (8,000 ms at 90 kHz). This exposes the actual encoded per-source duration difference rather than masking it through a persistent remuxer. These short runs do not establish the long-session consequence of repeated duration differences.

A separate native-to-native raw RTP/RTCP experiment checked sender reports independently of Chrome. A sender report referenced the timestamp of the current transmitted frame, not the subsequent timestamp increment. Under a 500 ms video-only input stall with the actual shared TimedTrack clock, video's report mapping moved by about 501 ms; audio's next report moved by about 502 ms. Subsequent mappings differed by roughly 1.2 ms or less through the remainder of the eight-second test. There was a temporary interval in which one track still had its old report. This did not demonstrate a permanent sender-report clock split. That raw test used a synthetic RTP payload and a fixed diagnostic pacer; it establishes SR serialization/mapping behavior, not real decoder rendering.

## Limits and remaining uncertainty

- Production uses HEVC/VAAPI and Discord's relay/receiver. This local software-H264 experiment does not reproduce that entire path or its bandwidth conditions.
- Audio detection observes decoded input samples. Presentation is estimated using `AudioContext.getOutputTimestamp()` and the processing block's playback time/sample position. The monitoring graph outputs silence. ScriptProcessor, device scheduling and output timestamp accuracy limit this estimate.
- Video presentation time describes compositor submission, not physical display scanout.
- Pulse pairing uses the nearest one-second click. Skew beyond 500 ms, missing pulses or a severe freeze can make pairing ambiguous; the raw observation arrays and receiver statistics must be inspected.
- The DOM monitor uses a common local MediaStream for playback. SDP MSID grouping is controlled separately, and Discord's downstream grouping is not observed by this experiment.
- Empty native SDES CNAME and missing stream grouping remain protocol/interoperability questions. The measured controls do not establish either as the cause of the reported persistent audio lead.
- No physical speaker/display loopback or Discord spectator rendering was measured. No claim that production desync is fixed follows from these results.

## Regression risks of potential fixes

- A fixed audio offset can reverse the sync error when the receiver already aligns the tracks or after a transient stall recovers.
- Bypassing or changing the adaptive video pacer risks restoring packet bursts and visible stuttering.
- Holding audio while waiting for video risks audible gaps. With interleaved demux backpressure, it can also deadlock unless a bounded queue design is demonstrated to remain live.
- Changing CNAME/MSID has no demonstrated benefit in these controls and introduces signaling/interoperability risk with Discord's relay and receiving clients.

The delivered change is an opt-in repeatable diagnostic and this evidence record. It adds no production runtime work and changes no pacing, receiver playout, catch-up policy, recovery behavior or audio offset. The next discriminating experiment is the same content detection against the actual HEVC/Discord receiving path, or an independently verified source-content timing defect upstream of the normalized feeder. That investigation should preserve the existing adaptive packet pacing.
