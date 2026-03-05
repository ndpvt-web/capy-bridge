// Run this once to generate placeholder icons
// Or replace with your own .png files

const fs = require('fs');
const { createCanvas } = require('canvas');

function generateIcon(size, filename) {
  // Since canvas might not be installed, create a minimal valid PNG
  // This is a 1x1 purple PNG scaled conceptually - replace with real icons
  const header = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a  // PNG signature
  ]);

  // For simplicity, just create a note about icons
  console.log(`Please add icon files: ${filename} (${size}x${size}px)`);
  console.log('You can use any PNG image as the extension icon.');
}

// Create simple SVG-based icons instead
const sizes = [16, 48, 128];

sizes.forEach(size => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <rect width="${size}" height="${size}" rx="${size * 0.15}" fill="#6C63FF"/>
    <text x="50%" y="55%" dominant-baseline="middle" text-anchor="middle" fill="white" font-size="${size * 0.5}px" font-family="Arial">C</text>
  </svg>`;
  fs.writeFileSync(`icon${size}.svg`, svg);
  console.log(`Created icon${size}.svg - convert to PNG for Chrome extension`);
});

console.log('\nTo convert SVGs to PNGs on macOS:');
console.log('  sips -s format png icon16.svg --out icon16.png');
console.log('  sips -s format png icon48.svg --out icon48.png');
console.log('  sips -s format png icon128.svg --out icon128.png');
console.log('\nOr just use any 16x16, 48x48, and 128x128 PNG files.');
