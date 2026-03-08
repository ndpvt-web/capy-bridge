const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const SCREENSHOTS = path.join(process.env.HOME, '.capy-bridge', 'screenshots');
fs.mkdirSync(SCREENSHOTS, { recursive: true });

const delay = (min, max) => new Promise(r => setTimeout(r, min + Math.random() * (max - min)));

async function main() {
  console.log('[1] Launching browser...');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 430, height: 932 },
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1',
    isMobile: true,
    hasTouch: true,
    locale: 'en-US',
  });
  const page = await context.newPage();

  // Block heavy resources
  await page.route('**/*.{mp4,webm}', r => r.abort());

  console.log('[2] Going to Instagram...');
  await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await delay(3000, 5000);
  await page.screenshot({ path: path.join(SCREENSHOTS, 'step1-landing.png') });
  console.log('    Screenshot: step1-landing.png');

  // Click "Log in" link on splash page
  console.log('[3] Clicking Log in...');
  const loginLink = await page.$('a[href="/accounts/login/"]')
    || await page.$('text=Log in')
    || await page.$('a:has-text("Log in")');
  if (loginLink) {
    await loginLink.click();
    await delay(3000, 5000);
  } else {
    // Try direct navigation
    await page.goto('https://www.instagram.com/accounts/login/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await delay(3000, 5000);
  }
  await page.screenshot({ path: path.join(SCREENSHOTS, 'step2-loginpage.png') });
  console.log('    Screenshot: step2-loginpage.png');

  // Fill credentials
  console.log('[4] Entering credentials...');
  const userInput = await page.$('input[name="username"]');
  const passInput = await page.$('input[name="password"]');

  if (userInput && passInput) {
    await userInput.click();
    await delay(300, 600);
    await userInput.fill('mindbiashacks');
    await delay(500, 1000);
    await passInput.click();
    await delay(300, 600);
    await passInput.fill('Dimaag@1');
    await delay(500, 1000);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'step3-filled.png') });
    console.log('    Screenshot: step3-filled.png');

    // Click submit
    console.log('[5] Submitting login...');
    const submitBtn = await page.$('button[type="submit"]');
    if (submitBtn) await submitBtn.click();
    await delay(5000, 8000);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'step4-afterlogin.png') });
    console.log('    Screenshot: step4-afterlogin.png');

    // Dismiss any dialogs (Save login info, Notifications)
    for (let i = 0; i < 3; i++) {
      const notNow = await page.$('button:has-text("Not Now")')
        || await page.$('button:has-text("Not now")')
        || await page.$('a:has-text("Not Now")');
      if (notNow) {
        console.log('    Dismissing dialog...');
        await notNow.click();
        await delay(2000, 3000);
      }
    }
    await page.screenshot({ path: path.join(SCREENSHOTS, 'step5-ready.png') });
    console.log('    Screenshot: step5-ready.png');

    // Check if we're on the feed
    const url = page.url();
    console.log('    Current URL:', url);

    if (url.includes('challenge') || url.includes('verify')) {
      console.log('[!] Instagram requires verification. Check screenshot.');
    } else if (url.includes('login')) {
      console.log('[!] Still on login page. Credentials may be wrong or 2FA required.');
    } else {
      console.log('[OK] Logged in successfully!');

      // Save browser state for reuse
      const state = await context.storageState();
      const profileDir = path.join(process.env.HOME, '.capy-bridge', 'profiles', 'mindbiashacks');
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, 'state.json'), JSON.stringify(state, null, 2));
      console.log('    Session saved to profiles/mindbiashacks/state.json');

      // Now try to create a post
      console.log('');
      console.log('[6] Creating post...');

      // Click create/new post button
      const createBtn = await page.$('svg[aria-label="New post"]')
        || await page.$('svg[aria-label="New Post"]')
        || await page.$('[aria-label="New post"]')
        || await page.$('[aria-label="New Post"]')
        || await page.$('[aria-label="Create"]');

      if (createBtn) {
        const parent = await createBtn.evaluateHandle(el => el.closest('a') || el.closest('button') || el.closest('div[role="button"]') || el.parentElement);
        await parent.click();
        console.log('    Clicked create button');
      } else {
        // Try the bottom nav create button or direct URL
        console.log('    Create button not found, trying direct nav...');
        await page.goto('https://www.instagram.com/create/style/', { waitUntil: 'domcontentloaded', timeout: 20000 });
      }
      await delay(3000, 5000);
      await page.screenshot({ path: path.join(SCREENSHOTS, 'step6-create.png') });
      console.log('    Screenshot: step6-create.png');

      // Look for file input or select button
      let fileInput = await page.$('input[type="file"]');
      if (!fileInput) {
        const selectBtn = await page.$('button:has-text("Select from computer")')
          || await page.$('button:has-text("Select From Computer")')
          || await page.$('button:has-text("Select")');
        if (selectBtn) {
          console.log('    Clicking select button...');
          await selectBtn.click();
          await delay(1000, 2000);
        }
        fileInput = await page.$('input[type="file"]');
      }

      if (fileInput) {
        console.log('[7] Uploading image...');
        await fileInput.setInputFiles('/Users/nivesh/.capy-bridge/uploads/test-post.png');
        await delay(4000, 6000);
        await page.screenshot({ path: path.join(SCREENSHOTS, 'step7-uploaded.png') });
        console.log('    Screenshot: step7-uploaded.png');

        // Click Next buttons (crop -> filter -> caption)
        for (let step = 0; step < 3; step++) {
          await delay(1500, 2500);
          const nextBtn = await page.$('button:has-text("Next")')
            || await page.$('div[role="button"]:has-text("Next")');
          if (nextBtn) {
            await nextBtn.click();
            console.log('    Clicked Next (step ' + (step+1) + ')');
            await delay(2000, 3000);
          } else break;
        }
        await page.screenshot({ path: path.join(SCREENSHOTS, 'step8-caption.png') });
        console.log('    Screenshot: step8-caption.png');

        // Type caption
        console.log('[8] Adding caption...');
        const caption = 'Morning rituals. Coffee, sunlight, and a clear mind. \u2615\n\nThe best ideas come when you stop chasing them.\n\n#mindset #morningroutine #productivity #mindbiashacks #coffeetime';
        const captionInput = await page.$('textarea[aria-label="Write a caption..."]')
          || await page.$('div[aria-label="Write a caption..."]')
          || await page.$('textarea')
          || await page.$('[contenteditable="true"]');
        if (captionInput) {
          await captionInput.click();
          await delay(300, 600);
          await captionInput.fill(caption);
          await delay(1000, 2000);
          console.log('    Caption added');
        } else {
          console.log('    [!] Caption input not found');
        }
        await page.screenshot({ path: path.join(SCREENSHOTS, 'step9-captioned.png') });
        console.log('    Screenshot: step9-captioned.png');

        // Click Share
        console.log('[9] Sharing post...');
        const shareBtn = await page.$('button:has-text("Share")')
          || await page.$('div[role="button"]:has-text("Share")');
        if (shareBtn) {
          await shareBtn.click();
          await delay(6000, 10000);
          await page.screenshot({ path: path.join(SCREENSHOTS, 'step10-shared.png') });
          console.log('    Screenshot: step10-shared.png');
          console.log('');
          console.log('[DONE] Post shared successfully!');
        } else {
          console.log('    [!] Share button not found');
        }
      } else {
        console.log('    [!] File input not found. Post creation may not be available on mobile web.');
        // List what elements ARE on the page
        const buttons = await page.$$eval('button', btns => btns.map(b => b.textContent.trim()).filter(Boolean));
        console.log('    Buttons on page:', buttons.join(', '));
      }
    }
  } else {
    console.log('[!] Login form not found. Page content:');
    const text = await page.evaluate(() => document.body.innerText.substring(0, 500));
    console.log(text);
  }

  // Final screenshot
  await page.screenshot({ path: path.join(SCREENSHOTS, 'final.png') });
  console.log('');
  console.log('All screenshots saved to:', SCREENSHOTS);

  await browser.close();
}

main().catch(err => { console.error('Error:', err.message); process.exit(1); });
