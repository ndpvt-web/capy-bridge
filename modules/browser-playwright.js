const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs/promises');

let browser = null;
let context = null;
let activePage = null;

const SCREENSHOTS_DIR = path.join(process.env.HOME, '.capy-bridge', 'screenshots');

async function ensureScreenshotsDir() {
  await fs.mkdir(SCREENSHOTS_DIR, { recursive: true });
}

// Launch or connect to browser
async function launch(options = {}) {
  if (browser) {
    return { status: 'already_running', pages: context ? context.pages().length : 0 };
  }

  await ensureScreenshotsDir();

  browser = await chromium.launch({
    headless: options.headless !== undefined ? options.headless : false,
    args: ['--no-sandbox', '--disable-web-security'],
  });

  context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
  });

  activePage = await context.newPage();

  return { status: 'launched', headless: options.headless || false };
}

// Navigate to URL
async function navigate(url) {
  if (!activePage) throw new Error('Browser not launched. Call /browser/launch first.');

  await activePage.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

  const title = await activePage.title();
  const currentUrl = activePage.url();
  const screenshotPath = await takeScreenshot();

  return { title, url: currentUrl, screenshot: screenshotPath };
}

// Take screenshot
async function takeScreenshot(options = {}) {
  if (!activePage) throw new Error('Browser not launched.');

  await ensureScreenshotsDir();
  const filename = `screenshot_${Date.now()}.png`;
  const filepath = path.join(SCREENSHOTS_DIR, filename);

  await activePage.screenshot({
    path: filepath,
    fullPage: options.fullPage || false,
  });

  return filepath;
}

// Click an element
async function click(selector) {
  if (!activePage) throw new Error('Browser not launched.');
  await activePage.click(selector, { timeout: 10000 });
  return { clicked: selector };
}

// Type text into an element
async function type(selector, text) {
  if (!activePage) throw new Error('Browser not launched.');
  await activePage.fill(selector, text);
  return { typed: text, into: selector };
}

// Get page content / extract text
async function extractText(selector) {
  if (!activePage) throw new Error('Browser not launched.');

  if (selector) {
    const el = await activePage.$(selector);
    if (!el) return { text: null, error: 'Element not found' };
    const text = await el.textContent();
    return { text, selector };
  }

  const text = await activePage.evaluate(() => document.body.innerText);
  return { text: text.substring(0, 50000) }; // Limit to 50KB
}

// Execute JavaScript in the page
async function evaluate(code) {
  if (!activePage) throw new Error('Browser not launched.');
  const result = await activePage.evaluate(code);
  return { result };
}

// Get all open pages/tabs
async function getPages() {
  if (!context) throw new Error('Browser not launched.');
  const pages = context.pages();
  return pages.map((p, i) => ({
    index: i,
    url: p.url(),
    title: '',  // Title requires async, simplified
    active: p === activePage,
  }));
}

// Switch to a different tab by index
async function switchTab(index) {
  if (!context) throw new Error('Browser not launched.');
  const pages = context.pages();
  if (index < 0 || index >= pages.length) throw new Error('Invalid tab index');
  activePage = pages[index];
  return { switched: index, url: activePage.url() };
}

// Open a new tab
async function newTab(url) {
  if (!context) throw new Error('Browser not launched.');
  activePage = await context.newPage();
  if (url) {
    await activePage.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  }
  return { url: activePage.url(), tabs: context.pages().length };
}

// Close browser
async function close() {
  if (browser) {
    await browser.close();
    browser = null;
    context = null;
    activePage = null;
  }
  return { status: 'closed' };
}

// Wait for selector
async function waitFor(selector, options = {}) {
  if (!activePage) throw new Error('Browser not launched.');
  await activePage.waitForSelector(selector, {
    timeout: options.timeout || 10000,
    state: options.state || 'visible',
  });
  return { found: selector };
}

// Scroll the page
async function scroll(direction = 'down', amount = 500) {
  if (!activePage) throw new Error('Browser not launched.');
  const delta = direction === 'up' ? -amount : amount;
  await activePage.mouse.wheel(0, delta);
  return { scrolled: direction, amount };
}

module.exports = {
  launch, navigate, takeScreenshot, click, type,
  extractText, evaluate, getPages, switchTab, newTab,
  close, waitFor, scroll,
};
