import { KokoroTTS } from 'kokoro-js';
console.log('Loading Kokoro model...');
try {
  const tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
    dtype: 'fp32',
    device: 'cpu',
  });
  console.log('Model loaded!');
  console.log('Voices:', tts.list_voices().length);
  const audio = await tts.generate('Hello world', { voice: 'af_heart' });
  console.log('Audio generated, samples:', audio.audio.length);
} catch(e) {
  console.error('Error:', e.stack || e.message);
}
