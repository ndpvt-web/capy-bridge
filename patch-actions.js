const fs = require('fs');
let code = fs.readFileSync('/Users/nivesh/capy-bridge/modules/instagram/actions.js', 'utf-8');

const createPostFn = `
// Create a new Instagram post (image + caption)
async function createPost(accountId, params = {}) {
  const entry = await ensureLoggedIn(accountId);
  const { page } = entry;

  try {
    const { imagePath, caption } = params;
    if (!imagePath) throw new Error('imagePath required');

    await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await humanDelay(3000, 5000);

    // Click the Create / New post button
    const createBtn = await page.$('svg[aria-label="New post"]')
      || await page.$('svg[aria-label="New Post"]')
      || await page.$('[aria-label="New post"]')
      || await page.$('[aria-label="New Post"]')
      || await page.$('[aria-label="Create"]');

    if (createBtn) {
      const parent = await createBtn.evaluateHandle(el => el.closest('a') || el.closest('button') || el.closest('div[role="button"]') || el.parentElement);
      await parent.click();
      await humanDelay(2000, 4000);
    }

    // Handle file input
    await humanDelay(1000, 2000);
    let fileInput = await page.$('input[type="file"]');
    if (!fileInput) {
      const selectBtn = await page.$('button:has-text("Select from computer")')
        || await page.$('button:has-text("Select From Computer")')
        || await page.$('button:has-text("Select")');
      if (selectBtn) await selectBtn.click();
      await humanDelay(1000, 2000);
      fileInput = await page.$('input[type="file"]');
    }

    if (!fileInput) throw new Error('Could not find file upload input');
    await fileInput.setInputFiles(imagePath);
    await humanDelay(3000, 5000);

    // Click through crop/filter/share steps
    for (let step = 0; step < 3; step++) {
      await humanDelay(1500, 2500);
      const nextBtn = await page.$('button:has-text("Next")')
        || await page.$('div[role="button"]:has-text("Next")');
      if (nextBtn) {
        await nextBtn.click();
        await humanDelay(2000, 3000);
      } else break;
    }

    // Add caption
    if (caption) {
      await humanDelay(1000, 2000);
      const captionInput = await page.$('textarea[aria-label="Write a caption..."]')
        || await page.$('div[aria-label="Write a caption..."]')
        || await page.$('textarea')
        || await page.$('[contenteditable="true"]');
      if (captionInput) {
        await captionInput.click();
        await humanDelay(300, 600);
        for (const char of caption) {
          await page.keyboard.type(char, { delay: 30 + Math.random() * 70 });
        }
        await humanDelay(1000, 2000);
      }
    }

    // Click Share
    const shareBtn = await page.$('button:has-text("Share")')
      || await page.$('div[role="button"]:has-text("Share")');
    if (shareBtn) {
      await shareBtn.click();
      await humanDelay(5000, 8000);
      return { posted: true, caption };
    }

    return { posted: false, reason: 'Could not find Share button' };
  } finally {
    await pool.release(accountId);
  }
}
`;

// Insert before module.exports
code = code.replace(
  'module.exports = {',
  createPostFn + '\nmodule.exports = {'
);

// Add createPost to exports
code = code.replace(
  '  screenshot,\n};',
  '  screenshot,\n  createPost,\n};'
);

fs.writeFileSync('/Users/nivesh/capy-bridge/modules/instagram/actions.js', code);
console.log('createPost function added successfully');
