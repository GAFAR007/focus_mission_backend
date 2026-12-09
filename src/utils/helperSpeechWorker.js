/**
 * WHAT: Isolated CPU-only Kokoro inference for the learning helper.
 * WHY: Natural personalised speech stays on our server, with no paid provider,
 * microphone, browser narrator, public result cache or student-data logging.
 * HOW: Load the fixed open model once in a child process and return PCM WAV
 * plus a measured amplitude envelope. Only the parent can send bounded scripts.
 */
async function main() {
  // Optional local engine: npm install --no-save --package-lock=false kokoro-js@1.2.1.
  // Not a production dependency; the worker is disabled on Render.
  const { KokoroTTS } = await import('kokoro-js');
  const tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: 'q8', device: 'cpu' });
  process.send({ ready: true });
  process.on('message', async ({ text, voice, serial }) => {
    try {
      if (typeof text !== 'string' || text.length > 900 || !['bf_isabella', 'bf_emma', 'bm_george', 'am_puck', 'af_heart'].includes(voice)) throw new Error('Invalid script');
      const audio = await tts.generate(text, { voice, speed: voice === 'bm_george' ? .92 : .98 });
      const samples = audio.audio;
      const rate = audio.sampling_rate;
      if (samples.length > rate * 90) throw new Error('Audio too long');
      const wav = Buffer.alloc(44 + samples.length * 2);
      wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
      wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
      wav.write('data', 36); wav.writeUInt32LE(samples.length * 2, 40);
      const envelope = [];
      for (let i = 0; i < samples.length; i++) {
        wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
      }
      for (let start = 0; start < samples.length; start += Math.round(rate / 10)) {
        let sum = 0, count = 0;
        for (let i = start; i < Math.min(samples.length, start + rate / 10); i += 8) { sum += samples[i] ** 2; count++; }
        envelope.push(Math.min(1, Math.sqrt(sum / Math.max(1, count)) * 8));
      }
      process.send({ serial, audio: wav.toString('base64'), duration: samples.length / rate, envelope, mime: 'audio/wav' });
    } catch (_) { process.send({ serial, error: true }); }
  });
}
main().catch(() => process.exit(1));
