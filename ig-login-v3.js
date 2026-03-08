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
  await delay(4000);

  console.log('[2] Filling credentials...');
  await page.fill('input[name="username"]', 'mindbiashacks');
  await delay(800);
  await page.fill('input[name="password"]', 'Dimaag@1');
  await delay(1000);

  console.log('[3] Clicking Log In (div with aria-label)...');
  // The button is a DIV with aria-label="Log In"
  await page.click('div[aria-label="Log In"]');
  
  console.log('[4] Waiting for response...');
  await delay(10000);
  await page.screenshot({ path: path.join(SS, 'v3-afterlogin.png') });
  
  const url = page.url();
  console.log('    URL:', url);

  // Check for errors on page
  const pageText = await page.evaluate(() => document.body.innerText.substring(0, 1000));
  if (pageText.includes('Sorry') || pageText.includes('incorrect') || pageText.includes('wrong')) {
    console.log('[!] Login error detected:', pageText.substring(0, 200));
  }

  // Dismiss dialogs
  for (let i = 0; i < 5; i++) {
    try {
      const btn = await page.$('button:has-text("Not Now")') || await page.$('button:has-text("Not now")') || await page.$('div[role="button"]:has-text("Not Now")');
      if (btn) { await btn.click(); console.log('    Dismissed dialog'); await delay(2000); }
      else break;
    } catch { break; }
  }

  await delay(2000);
  await page.screenshot({ path: path.join(SS, 'v3-ready.png') });
  const finalUrl = page.url();
  console.log('    Final URL:', finalUrl);

  if (finalUrl.includes('login') || finalUrl.includes('challenge')) {
    console.log('[FAIL] Not logged in.');
    // Show what is on the page
    const content = await page.evaluate(() => document.body.innerText.substring(0, 500));
    console.log('Page content:', content);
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

  // --- POST CREATION ---
  console.log('');
  console.log('=== CREATING POST ===');
  
  // Find all interactive elements
  const svgLabels = await page.evaluate(() => Array.from(document.querySelectorAll('svg[aria-label]')).map(s => s.getAttribute('aria-label')));
  console.log('[5] SVG elements:', svgLabels.join(', '));

  // Click New post / Create
  let clicked = false;
  for (const label of ['New post', 'New Post', 'Create', 'New']) {
    const el = await page.$(`[aria-label="${label}"]`);
    if (el) {
      await el.click();
      console.log('    Clicked:', label);
      clicked = true;
      break;
    }
  }
  
  if (!clicked) {
    // Try direct navigation to create page
    console.log('    Trying direct navigation...');
    await page.goto('https://www.instagram.com/create/style/', { waitUntil: 'domcontentloaded', timeout: 20000 });
  }
  
  await delay(4000);
  await page.screenshot({ path: path.join(SS, 'v3-create.png') });

  // Look for file input
  let fileInput = await page.$('input[type="file"]');
  if (!fileInput) {
    // Check for any buttons that might trigger file selection
    const btns = await page.$$eval('button, div[role="button"]', els => els.map(e => e.textContent.trim()).filter(Boolean));
    console.log('    Buttons on page:', btns.join(' | '));
    
    const selectBtn = await page.$('button:has-text("Select from computer")') 
      || await page.$('button:has-text("Select From Computer")')
      || await page.$('button:has-text("Select from Computer")')
      || await page.$('div[role="button"]:has-text("Select")');
    if (selectBtn) {
      await selectBtn.click();
      await delay(2000);
      fileInput = await page.$('input[type="file"]');
    }
  }

  if (fileInput) {
    console.log('[6] Uploading image...');
    await fileInput.setInputFiles('/Users/nivesh/.capy-bridge/uploads/test-post.png');
    await delay(5000);
    await page.screenshot({ path: path.join(SS, 'v3-uploaded.png') });
    console.log('    Image uploaded');

    // Click Next buttons
    for (let i = 1; i <= 3; i++) {
      const nextDiv = await page.$('div[role="button"]:has-text("Next")') || await page.$('button:has-text("Next")');
      if (nextDiv) {
        await nextDiv.click();
        console.log('    Next #' + i);
        await delay(3000);
      } else break;
    }
    await page.screenshot({ path: path.join(SS, 'v3-precaption.png') });

    // Caption
    console.log('[7] Adding caption...');
    const textarea = await page.$('textarea') || await page.$('[contenteditable="true"]') || await page.$('[aria-label*="caption"]');
    if (textarea) {
      await textarea.click();
      await textarea.fill('Morning rituals. Coffee, sunlight, and a clear mind.\n\nThe best ideas come when you stop chasing them.\n\n#mindset #morningroutine #productivity #mindbiashacks');
      console.log('    Caption written');
    } else {
      console.log('    No caption input found');
    }
    await delay(2000);
    await page.screenshot({ path: path.join(SS, 'v3-captioned.png') });

    // Share
    console.log('[8] Sharing post...');
    const shareDiv = await page.$('div[role="button"]:has-text("Share")') || await page.$('button:has-text("Share")');
    if (shareDiv) {
      await shareDiv.click();
      console.log('    Share clicked, waiting...');
      await delay(10000);
      await page.screenshot({ path: path.join(SS, 'v3-shared.png') });
      console.log('');
      console.log('[SUCCESS] Post shared!');
    } else {
      console.log('    Share button not found');
      const allBtns = await page.$$eval('button, div[role="button"]', els => els.map(e => e.textContent.trim()).filter(Boolean));
      console.log('    Available:', allBtns.join(' | '));
    }
  } else {
    console.log('    [!] File input not available');
  }

  await page.screenshot({ path: path.join(SS, 'v3-final.png') });
  await browser.close();
  console.log('\nDone. Screenshots in:', SS);
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
