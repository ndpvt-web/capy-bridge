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
    isMobile: true, hasTouch: true,
  });
  const page = await context.newPage();

  console.log('[1] Going to login page...');
  await page.goto('https://www.instagram.com/accounts/login/', { waitUntil: 'networkidle', timeout: 30000 });
  await delay(5000);

  console.log('[2] Typing credentials (keyboard input for React)...');
  // Click into username field and TYPE (not fill) to trigger React onChange
  const userInput = await page.$('input[name="username"]');
  await userInput.click();
  await delay(300);
  await page.keyboard.type('mindbiashacks', { delay: 50 });
  await delay(500);

  const passInput = await page.$('input[name="password"]');
  await passInput.click();
  await delay(300);
  await page.keyboard.type('Dimaag@1', { delay: 50 });
  await delay(1500);

  // Check if button is now enabled
  const btnState = await page.evaluate(() => {
    const btn = document.querySelector('div[aria-label="Log In"]');
    return btn ? { disabled: btn.getAttribute('aria-disabled'), text: btn.textContent } : 'not found';
  });
  console.log('    Button state:', JSON.stringify(btnState));
  await page.screenshot({ path: path.join(SS, 'v4-filled.png') });

  console.log('[3] Clicking Log In...');
  // Click the div button
  try {
    await page.click('div[aria-label="Log In"]', { timeout: 5000 });
    console.log('    Clicked aria-label div');
  } catch {
    // Fallback: submit form directly
    console.log('    Div click failed, trying form submit...');
    await page.evaluate(() => {
      const form = document.getElementById('login_form');
      if (form) form.submit();
    });
    console.log('    Form submitted');
  }

  console.log('[4] Waiting for navigation...');
  try {
    await page.waitForNavigation({ timeout: 15000 });
  } catch {
    // May not navigate, just wait
  }
  await delay(8000);
  await page.screenshot({ path: path.join(SS, 'v4-afterlogin.png') });

  const url = page.url();
  console.log('    URL:', url);

  // Check page content for errors
  const pageContent = await page.evaluate(() => document.body.innerText.substring(0, 500));
  if (pageContent.toLowerCase().includes('sorry') || pageContent.toLowerCase().includes('incorrect') || pageContent.toLowerCase().includes('wrong') || pageContent.toLowerCase().includes('error')) {
    console.log('[!] Error on page:', pageContent.substring(0, 200));
  }

  // Dismiss save login / notification dialogs
  for (let i = 0; i < 5; i++) {
    const notNow = await page.$('button:has-text("Not Now")') || await page.$('button:has-text("Not now")') || await page.$('div[role="button"]:has-text("Not Now")');
    if (notNow) { await notNow.click(); console.log('    Dismissed dialog'); await delay(2000); }
    else break;
  }

  await delay(2000);
  await page.screenshot({ path: path.join(SS, 'v4-ready.png') });
  const finalUrl = page.url();
  console.log('    Final URL:', finalUrl);

  if (finalUrl.includes('login') || finalUrl.includes('challenge') || finalUrl.includes('verify')) {
    console.log('[STOPPED] Login did not complete. Check screenshots.');
    await browser.close();
    return;
  }

  console.log('[OK] LOGGED IN!');

  // Save session
  const state = await context.storageState();
  const pDir = path.join(process.env.HOME, '.capy-bridge', 'profiles', 'mindbiashacks');
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, 'state.json'), JSON.stringify(state, null, 2));
  console.log('    Session saved');

  // ======= CREATE POST =======
  console.log('');
  console.log('=== CREATING POST ===');

  const svgs = await page.evaluate(() => Array.from(document.querySelectorAll('svg[aria-label]')).map(s => s.getAttribute('aria-label')));
  console.log('[5] SVGs:', svgs.join(', '));

  let postStarted = false;
  for (const label of ['New post', 'New Post', 'Create']) {
    const el = await page.$(`[aria-label="${label}"]`);
    if (el) { await el.click(); console.log('    Clicked:', label); postStarted = true; break; }
  }
  if (!postStarted) {
    await page.goto('https://www.instagram.com/create/style/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    console.log('    Navigated to create page');
  }

  await delay(4000);
  await page.screenshot({ path: path.join(SS, 'v4-create.png') });

  // File input
  let fileInput = await page.$('input[type="file"]');
  if (!fileInput) {
    const selBtn = await page.$('button:has-text("Select from computer")') || await page.$('button:has-text("Select")') || await page.$('div[role="button"]:has-text("Select")');
    if (selBtn) { await selBtn.click(); await delay(2000); fileInput = await page.$('input[type="file"]'); }
  }

  if (fileInput) {
    console.log('[6] Uploading...');
    await fileInput.setInputFiles('/Users/nivesh/.capy-bridge/uploads/test-post.png');
    await delay(5000);
    await page.screenshot({ path: path.join(SS, 'v4-uploaded.png') });

    for (let i = 1; i <= 3; i++) {
      const next = await page.$('div[role="button"]:has-text("Next")') || await page.$('button:has-text("Next")');
      if (next) { await next.click(); console.log('    Next #' + i); await delay(3000); } else break;
    }
    await page.screenshot({ path: path.join(SS, 'v4-precaption.png') });

    console.log('[7] Caption...');
    const ta = await page.$('textarea') || await page.$('[contenteditable="true"]');
    if (ta) {
      await ta.click(); await delay(300);
      await ta.fill('Morning rituals. Coffee, sunlight, and a clear mind.\n\nThe best ideas come when you stop chasing them.\n\n#mindset #morningroutine #productivity #mindbiashacks');
      console.log('    Done');
    }
    await delay(2000);

    console.log('[8] Share...');
    const share = await page.$('div[role="button"]:has-text("Share")') || await page.$('button:has-text("Share")');
    if (share) {
      await share.click();
      await delay(10000);
      await page.screenshot({ path: path.join(SS, 'v4-shared.png') });
      console.log('[SUCCESS] POST SHARED!');
    } else {
      console.log('    Share not found');
    }
  } else {
    console.log('    File input not found');
  }

  await page.screenshot({ path: path.join(SS, 'v4-final.png') });
  await browser.close();
  console.log('Done.');
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
