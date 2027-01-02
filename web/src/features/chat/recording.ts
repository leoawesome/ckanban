const limit = 300_000;
const release = (stream: MediaStream) => stream.getTracks().forEach(track => track.stop());

export function unavailable() {
  if (!window.isSecureContext) return "Open the board with HTTPS or on localhost to use the microphone.";
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder || !window.OfflineAudioContext)
    return "This browser can’t record and convert sound. Open the board in a recent Chrome or Safari.";
}

export function microphoneError(error: unknown, agent: string) {
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    if (/Chrome|CriOS/.test(agent)) return "In Chrome, open site controls beside the address, choose Permissions and allow Microphone. Check Chrome’s microphone access in device settings too.";
    if (/Safari/.test(agent)) return "In Safari, open the page menu beside the address, choose Website Settings and allow Microphone.";
    return "Allow microphone access in this site’s browser permissions and your device settings.";
  }
  return "Couldn’t record sound. Check your microphone and try speaking again.";
}

// A failed meter must never prevent recording. Nothing connects to the speakers.
function meter(stream: MediaStream, level: (volume: number) => void) {
  let context: AudioContext | undefined;
  try {
    context = new AudioContext();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    source.connect(analyser);
    analyser.fftSize = 2048;
    const samples = new Float32Array(analyser.fftSize);
    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let energy = 0;
      for (const sample of samples) energy += sample * sample;
      level(Math.min(1, 10 * Math.sqrt(energy / samples.length)));
    }, 60);
    return () => {
      clearInterval(timer);
      source.disconnect();
      void context?.close();
    };
  } catch {
    void context?.close();
  }
}

export async function startRecording(signal: AbortSignal, started: (stop: () => void) => void,
  level?: (volume: number) => void) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  try {
    signal.throwIfAborted();
    const track = stream.getAudioTracks()[0];
    if (!track || track.readyState !== "live") throw new Error("Microphone unavailable");
    const mimeType = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"].find(type => MediaRecorder.isTypeSupported?.(type));
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : {});
    const parts: Blob[] = [];
    let timer: ReturnType<typeof setTimeout>;
    let muted: ReturnType<typeof setTimeout> | undefined;
    let stopMeter: (() => void) | undefined;
    let stopping = false;
    let listening = false;
    function cleanup() {
      clearTimeout(timer);
      clearTimeout(muted);
      track.onmute = track.onunmute = track.onended = null;
      stopMeter?.();
      stopMeter = undefined;
    }
    let cancel: () => void;
    try {
      await new Promise<void>((resolve, reject) => {
        function stopRecording() {
          if (stopping) return;
          stopping = true;
          cleanup();
          timer = setTimeout(() => parts.length ? resolve() : reject(new Error("Recorder timed out")), 8000);
          try {
            if (recorder.state !== "inactive") recorder.stop();
          } catch (error) {
            if (parts.length) resolve();
            else reject(error);
          } finally {
            release(stream);
          }
        }
        cancel = () => { reject(signal.reason); stopRecording(); };
        signal.addEventListener("abort", cancel);
        track.onended = recorder.onerror = stopRecording;
        function mute() {
          muted ??= setTimeout(stopRecording, 2000);
        }
        function unmute() {
          clearTimeout(muted);
          muted = undefined;
          if (listening || stopping) return;
          listening = true;
          if (level) stopMeter = meter(stream, level);
          started(stopRecording);
        }
        track.onmute = mute;
        track.onunmute = unmute;
        recorder.ondataavailable = event => { if (event.data.size) parts.push(event.data); };
        recorder.onstop = () => resolve();
        recorder.start();
        timer = setTimeout(stopRecording, limit);
        if (track.muted) mute();
        else unmute();
      });
    } finally {
      cleanup();
      signal.removeEventListener("abort", cancel!);
    }
    if (!listening || !parts.length) throw new Error("No audio");
    return new Blob(parts, { type: parts[0].type || recorder.mimeType });
  } finally {
    release(stream);
  }
}

// The encoder can pad the last packet, and a background tab can run its timer late.
export async function makeWav(blob: Blob) {
  const decoded = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(await blob.arrayBuffer());
  const render = new OfflineAudioContext(1, Math.min(limit * 16, Math.ceil(decoded.duration * 16000)), 16000);
  const source = render.createBufferSource();
  source.buffer = decoded;
  source.connect(render.destination);
  source.start();
  return pcmWav((await render.startRendering()).getChannelData(0));
}

export async function pcmWav(samples: Float32Array) {
  const data = new DataView(new ArrayBuffer(44 + samples.length * 2));
  function tag(offset: number, value: string) {
    for (let i=0; i<value.length; i++) data.setUint8(offset+i, value.charCodeAt(i));
  }
  tag(0,'RIFF');
  data.setUint32(4, data.byteLength - 8, true);
  tag(8,'WAVEfmt ');
  data.setUint32(16,16,true);
  data.setUint16(20,1,true);
  data.setUint16(22,1,true);
  data.setUint32(24,16000,true);
  data.setUint32(28,32000,true);
  data.setUint16(32,2,true);
  data.setUint16(34,16,true);
  tag(36,'data');
  data.setUint32(40,samples.length*2,true);
  for (let i=0; i<samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    data.setInt16(44+2*i, Math.round(value*(value<0?32768:32767)), true);
    if (i && i % 262144 === 0) await new Promise(resolve => setTimeout(resolve, 0));
  }
  return new Blob([data], { type: "audio/wav" });
}
