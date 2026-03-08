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

  console.log('[1] Login page...');
  await page.goto('https://www.instagram.com/accounts/login/', { waitUntil: 'networkidle', timeout: 30000 });
  await delay(5000);

  console.log('[2] Typing username...');
  await page.click('input[name="username"]');
  await delay(300);
  await page.keyboard.type('mindbiashacks', { delay: 60 });
  await delay(600);

  console.log('[3] Typing password...');
  await page.click('input[name="password"]');
  await delay(300);
  await page.keyboard.type('Dimaag@1', { delay: 60 });
  await delay(1000);

  console.log('[4] Pressing Enter to submit...');
  await page.keyboard.press('Enter');

  console.log('[5] Waiting 12s for login...');
  await delay(12000);
  await page.screenshot({ path: path.join(SS, 'v5-afterlogin.png') });

  const url = page.url();
  console.log('    URL:', url);

  // Dismiss all dialogs
  for (let i = 0; i < 5; i++) {
    const btns = await page.$$('button');
    for (const btn of btns) {
      const text = await btn.textContent().catch(() => '');
      if (text.trim().toLowerCase().includes('not now')) {
        await btn.click().catch(() => {});
        console.log('    Dismissed:', text.trim());
        await delay(2000);
        break;
      }
    }
  }

  await delay(2000);
  await page.screenshot({ path: path.join(SS, 'v5-ready.png') });
  const finalUrl = page.url();
  console.log('    Final URL:', finalUrl);

  if (finalUrl.includes('login') || finalUrl.includes('challenge') || finalUrl.includes('verify')) {
    const txt = await page.evaluate(() => document.body.innerText.substring(0, 500));
    console.log('[STOPPED]', txt.substring(0, 300));
    await browser.close();
    return;
  }

  console.log('[OK] LOGGED IN!');

  // Save state
  const state = await context.storageState();
  const pDir = path.join(process.env.HOME, '.capy-bridge', 'profiles', 'mindbiashacks');
  fs.mkdirSync(pDir, { recursive: true });
  fs.writeFileSync(path.join(pDir, 'state.json'), JSON.stringify(state, null, 2));
  console.log('    Session saved');

  // === POST ===
  console.log('');
  console.log('=== POST ===');

  // Scan for create button
  const allAriaLabels = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('[aria-label]')).map(e => e.getAttribute('aria-label')).filter(Boolean);
  });
  console.log('[6] Aria labels:', allAriaLabels.filter(l => l.toLowerCase().includes('new') || l.toLowerCase().includes('create') || l.toLowerCase().includes('post')).join(', ') || 'none matched');
  console.log('    All labels:', allAriaLabels.join(', '));

  let postStarted = false;
  for (const label of ['New post', 'New Post', 'Create', 'New']) {
    const el = await page.$(`[aria-label="${label}"]`);
    if (el) { await el.click(); console.log('    Clicked:', label); postStarted = true; break; }
  }
  if (!postStarted) {
    console.log('    Going to /create/style/...');
    await page.goto('https://www.instagram.com/create/style/', { waitUntil: 'domcontentloaded', timeout: 20000 });
  }
  await delay(4000);
  await page.screenshot({ path: path.join(SS, 'v5-create.png') });

  // Upload
  let fi = await page.$('input[type="file"]');
  if (!fi) {
    const allBtns = await page.$$eval('button, div[role="button"]', els => els.map(e => ({ text: e.textContent.trim(), tag: e.tagName })));
    console.log('    Buttons:', JSON.stringify(allBtns.filter(b => b.text)));
    const sel = await page.$('button:has-text("Select")') || await page.$('div[role="button"]:has-text("Select")');
    if (sel) { await sel.click(); await delay(2000); fi = await page.$('input[type="file"]'); }
  }

  if (fi) {
    console.log('[7] Uploading...');
    await fi.setInputFiles('/Users/nivesh/.capy-bridge/uploads/test-post.png');
    await delay(5000);
    await page.screenshot({ path: path.join(SS, 'v5-uploaded.png') });

    for (let i = 1; i <= 3; i++) {
      const n = await page.$('div[role="button"]:has-text("Next")') || await page.$('button:has-text("Next")');
      if (n) { await n.click(); console.log('    Next ' + i); await delay(3000); } else break;
    }

    console.log('[8] Caption...');
    const ta = await page.$('textarea') || await page.$('[contenteditable="true"]');
    if (ta) { await ta.click(); await ta.fill('Morning rituals. Coffee, sunlight, and a clear mind.\n\n#mindset #morningroutine #productivity #mindbiashacks'); console.log('    Done'); }
    await delay(2000);

    console.log('[9] Share...');
    await page.screenshot({ path: path.join(SS, 'v5-preshare.png') });
    const sh = await page.$('div[role="button"]:has-text("Share")') || await page.$('button:has-text("Share")');
    if (sh) { await sh.click(); await delay(10000); await page.screenshot({ path: path.join(SS, 'v5-shared.png') }); console.log('[SUCCESS] POSTED!'); }
    else { console.log('    No share button'); }
  } else {
    console.log('    No file input');
  }

  await page.screenshot({ path: path.join(SS, 'v5-final.png') });
  await browser.close();
  console.log('Done.');
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
