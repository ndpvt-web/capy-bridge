const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const SS = path.join(process.env.HOME, '.capy-bridge', 'screenshots');
fs.mkdirSync(SS, { recursive: true });

const delay = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 430, height: 932 },
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1',
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();

  console.log('[1] Going directly to login page...');
  await page.goto('https://www.instagram.com/accounts/login/', { waitUntil: 'networkidle', timeout: 30000 });
  await delay(4000);

  console.log('[2] Filling credentials...');
  await page.fill('input[name="username"]', 'mindbiashacks');
  await delay(800);
  await page.fill('input[name="password"]', 'Dimaag@1');
  await delay(800);
  await page.screenshot({ path: path.join(SS, 'v2-filled.png') });

  console.log('[3] Clicking Log in button...');
  // Try multiple selectors
  const clicked = await page.evaluate(() => {
    // Find button with text "Log in" or "Log In"
    const buttons = document.querySelectorAll('button');
    for (const btn of buttons) {
      const text = btn.textContent.trim().toLowerCase();
      if (text === 'log in') {
        btn.click();
        return 'clicked: ' + btn.outerHTML.substring(0, 100);
      }
    }
    // Fallback: submit form
    const form = document.querySelector('form');
    if (form) { form.submit(); return 'form submitted'; }
    return 'no button found';
  });
  console.log('    Result:', clicked);

  console.log('[4] Waiting for navigation...');
  await delay(8000);
  await page.screenshot({ path: path.join(SS, 'v2-afterlogin.png') });
  const url = page.url();
  console.log('    URL:', url);

  // Check for error messages
  const errorText = await page.evaluate(() => {
    const err = document.querySelector('#slfErrorAlert') || document.querySelector('[role="alert"]');
    return err ? err.textContent.trim() : null;
  });
  if (errorText) console.log('    Error:', errorText);

  // Dismiss dialogs
  for (let i = 0; i < 3; i++) {
    try {
      const btn = await page.$('button:has-text("Not Now")') || await page.$('button:has-text("Not now")');
      if (btn) { await btn.click(); console.log('    Dismissed dialog'); await delay(2000); }
      else break;
    } catch { break; }
  }

  await page.screenshot({ path: path.join(SS, 'v2-final.png') });
  console.log('    Final URL:', page.url());

  // If logged in, save state and attempt post
  if (!page.url().includes('login') && !page.url().includes('challenge')) {
    console.log('[OK] LOGGED IN!');

    // Save session
    const state = await context.storageState();
    const pDir = path.join(process.env.HOME, '.capy-bridge', 'profiles', 'mindbiashacks');
    fs.mkdirSync(pDir, { recursive: true });
    fs.writeFileSync(path.join(pDir, 'state.json'), JSON.stringify(state, null, 2));
    console.log('    Session saved');

    // --- CREATE POST ---
    console.log('');
    console.log('[5] Starting post creation...');
    // Look for create button in bottom nav or top
    const allBtns = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('svg')).map(s => s.getAttribute('aria-label')).filter(Boolean);
    });
    console.log('    SVG labels found:', allBtns.join(', '));

    // Try clicking New post
    let postStarted = false;
    for (const label of ['New post', 'New Post', 'Create']) {
      const el = await page.$(`[aria-label="${label}"]`);
      if (el) {
        await el.click();
        console.log('    Clicked:', label);
        postStarted = true;
        break;
      }
    }
    if (!postStarted) {
      // Try bottom nav plus icon
      const links = await page.$$('a[href="/create/style/"]');
      if (links.length) { await links[0].click(); postStarted = true; console.log('    Clicked create link'); }
    }
    await delay(3000);
    await page.screenshot({ path: path.join(SS, 'v2-create.png') });

    // Upload file
    let fileInput = await page.$('input[type="file"]');
    if (!fileInput) {
      // Click "Select from computer" if visible
      const selBtn = await page.$('button:has-text("Select")') || await page.$('button:has-text("select")');
      if (selBtn) { await selBtn.click(); await delay(2000); }
      fileInput = await page.$('input[type="file"]');
    }

    if (fileInput) {
      console.log('[6] Uploading image...');
      await fileInput.setInputFiles('/Users/nivesh/.capy-bridge/uploads/test-post.png');
      await delay(5000);
      await page.screenshot({ path: path.join(SS, 'v2-uploaded.png') });

      // Click Next buttons
      for (let i = 0; i < 3; i++) {
        const next = await page.$('button:has-text("Next")') || await page.$('div[role="button"]:has-text("Next")');
        if (next) { await next.click(); console.log('    Next clicked'); await delay(2500); }
        else break;
      }
      await page.screenshot({ path: path.join(SS, 'v2-caption.png') });

      // Add caption
      console.log('[7] Adding caption...');
      const cap = await page.$('textarea') || await page.$('[contenteditable="true"]') || await page.$('[aria-label*="caption"]');
      if (cap) {
        await cap.click();
        await cap.fill('Morning rituals. Coffee, sunlight, and a clear mind.\n\nThe best ideas come when you stop chasing them.\n\n#mindset #morningroutine #productivity #mindbiashacks');
        console.log('    Caption added');
      }
      await delay(1500);
      await page.screenshot({ path: path.join(SS, 'v2-precaption.png') });

      // Share
      console.log('[8] Sharing...');
      const share = await page.$('button:has-text("Share")') || await page.$('div[role="button"]:has-text("Share")');
      if (share) {
        await share.click();
        await delay(8000);
        await page.screenshot({ path: path.join(SS, 'v2-shared.png') });
        console.log('[DONE] Post shared!');
      } else {
        console.log('    Share button not found');
        const btns2 = await page.$$eval('button', bs => bs.map(b => b.textContent.trim()).filter(Boolean));
        console.log('    Buttons:', btns2.join(', '));
      }
    } else {
      console.log('    File input not found');
    }
  } else {
    console.log('[FAIL] Not logged in. URL:', page.url());
  }

  await page.screenshot({ path: path.join(SS, 'v2-end.png') });
  await browser.close();
  console.log('Done.');
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
