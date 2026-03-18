import { KokoroTTS } from 'kokoro-js';
console.log('Loading Kokoro model...');
try {
  const tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
    dtype: 'q4',
  });
  console.log('SUCCESS: Model loaded!');
  console.log('Voices:', tts.list_voices().length);
} catch(e) {
  console.error('FULL ERROR:', e.stack);
}
