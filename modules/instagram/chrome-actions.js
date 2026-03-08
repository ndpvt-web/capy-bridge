/**
 * Instagram Actions via Chrome Extension (Real Browser)
 *
 * Controls the user's REAL Chrome browser through the extension.
 * This bypasses all headless detection because it IS a real browser.
 *
 * Uses chrome-bridge.executeScript() to run JavaScript in Instagram tabs.
 * For React inputs, uses the native value setter hack to properly trigger events.
 */

const chromeBridge = require('../chrome-bridge');
const path = require('path');
const fs = require('fs');

const UPLOADS_DIR = path.join(process.env.HOME, '.capy-bridge', 'uploads');

// Helper: wait ms
function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// Helper: run JS in a tab and return result
async function exec(tabId, code) {
  const result = await chromeBridge.executeScript(tabId, code);
  if (result.result && result.result.error) {
    throw new Error(result.result.error);
  }
  return result.result;
}

// Helper: wait for a selector to appear in the page
async function waitForSelector(tabId, selector, timeoutMs = 15000) {
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    const found = await exec(tabId, `
      (function() {
        const el = document.querySelector('${selector.replace(/'/g, "\\'")}');
        return el ? true : false;
      })()
    `);
    if (found) return true;
    await sleep(500);
  }
  throw new Error(`Timeout waiting for selector: ${selector}`);
}

// Helper: wait for URL to change
async function waitForUrlChange(tabId, originalUrl, timeoutMs = 20000) {
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    const currentUrl = await exec(tabId, 'window.location.href');
    if (currentUrl !== originalUrl) return currentUrl;
    await sleep(1000);
  }
  return null; // didn't change
}

// Helper: fill a React-controlled input using native setter
async function fillReactInput(tabId, selector, value) {
  return exec(tabId, `
    (function() {
      const el = document.querySelector('${selector.replace(/'/g, "\\'")}');
      if (!el) return { error: 'Element not found: ${selector}' };

      // Focus the element
      el.focus();
      el.click();

      // Use native value setter to bypass React's controlled component
      const nativeSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, 'value'
      ).set;
      nativeSetter.call(el, '${value.replace(/'/g, "\\'")}');

      // Dispatch events that React listens to
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));

      // Also try the React internal fiber approach
      const reactKey = Object.keys(el).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'));
      if (reactKey) {
        const fiber = el[reactKey];
        if (fiber && fiber.memoizedProps && fiber.memoizedProps.onChange) {
          fiber.memoizedProps.onChange({ target: { value: '${value.replace(/'/g, "\\'")}' } });
        }
      }

      return { filled: true, selector: '${selector}', value: '${value.replace(/'/g, "\\'")}' };
    })()
  `);
}

// ============================================
// INSTAGRAM OPERATIONS VIA REAL CHROME
// ============================================

/**
 * Login to Instagram using the real Chrome browser.
 * This works because Chrome has real fingerprints, cookies, WebGL, etc.
 */
async function login(username, password) {
  const steps = [];

  // Step 1: Check if extension is connected
  if (!chromeBridge.isConnected()) {
    throw new Error('Chrome Extension not connected. Please ensure it is installed and enabled.');
  }
  steps.push({ step: 'extension_connected', ok: true });

  // Step 2: Create a new tab for Instagram
  const tab = await chromeBridge.createTab('https://www.instagram.com/accounts/login/');
  const tabId = tab.tabId;
  steps.push({ step: 'tab_created', tabId });

  // Step 3: Wait for page to load
  await sleep(3000);

  // Step 4: Check if we're already logged in (redirected to feed)
  const currentUrl = await exec(tabId, 'window.location.href');
  if (!currentUrl.includes('/accounts/login')) {
    steps.push({ step: 'already_logged_in', url: currentUrl });
    return { success: true, tabId, steps, alreadyLoggedIn: true };
  }

  // Step 5: Handle cookie consent / "Allow cookies" button if present
  try {
    await exec(tabId, `
      (function() {
        // Look for "Allow all cookies" or "Accept" buttons
        const buttons = document.querySelectorAll('button');
        for (const btn of buttons) {
          const text = btn.textContent.toLowerCase();
          if (text.includes('allow') || text.includes('accept') || text.includes('cookie')) {
            btn.click();
            return { clicked: 'cookie_consent' };
          }
        }
        return { clicked: null };
      })()
    `);
    await sleep(1000);
  } catch (e) {
    // Cookie banner may not be present, that's fine
  }
  steps.push({ step: 'cookie_consent_handled' });

  // Step 6: Wait for login form
  try {
    await waitForSelector(tabId, 'input[name="username"]', 10000);
  } catch (e) {
    // Maybe the page loaded differently, get content for debugging
    const content = await chromeBridge.getPageContent(tabId);
    steps.push({ step: 'login_form_not_found', pageText: content.text?.substring(0, 500) });
    throw new Error('Login form not found. Page content: ' + (content.text || '').substring(0, 200));
  }
  steps.push({ step: 'login_form_found' });

  // Step 7: Clear and fill username using React-compatible method
  await exec(tabId, `
    (function() {
      const input = document.querySelector('input[name="username"]');
      input.focus();
      input.value = '';
      return true;
    })()
  `);
  await sleep(300);
  await fillReactInput(tabId, 'input[name="username"]', username);
  await sleep(500);
  steps.push({ step: 'username_filled' });

  // Step 8: Clear and fill password
  await exec(tabId, `
    (function() {
      const input = document.querySelector('input[name="password"]');
      input.focus();
      input.value = '';
      return true;
    })()
  `);
  await sleep(300);
  await fillReactInput(tabId, 'input[name="password"]', password);
  await sleep(500);
  steps.push({ step: 'password_filled' });

  // Step 9: Verify fields have values
  const fieldCheck = await exec(tabId, `
    (function() {
      const u = document.querySelector('input[name="username"]');
      const p = document.querySelector('input[name="password"]');
      return {
        usernameValue: u ? u.value : null,
        passwordValue: p ? (p.value ? '***' : 'empty') : null,
      };
    })()
  `);
  steps.push({ step: 'field_check', ...fieldCheck });

  // Step 10: Find and click the login button
  await sleep(500);
  const loginClicked = await exec(tabId, `
    (function() {
      // Try multiple selectors for the login button
      const selectors = [
        'button[type="submit"]',
        'div[role="button"]:not([aria-disabled="true"])',
        'button:not([disabled])',
      ];

      for (const sel of selectors) {
        const els = document.querySelectorAll(sel);
        for (const el of els) {
          const text = el.textContent.toLowerCase().trim();
          if (text === 'log in' || text === 'login') {
            el.click();
            return { clicked: true, selector: sel, text: text };
          }
        }
      }

      // Fallback: submit the form directly
      const form = document.querySelector('form');
      if (form) {
        form.submit();
        return { clicked: true, method: 'form_submit' };
      }

      return { clicked: false, error: 'No login button found' };
    })()
  `);
  steps.push({ step: 'login_clicked', ...loginClicked });

  // Step 11: Wait for navigation
  await sleep(5000);

  // Step 12: Check result
  const finalUrl = await exec(tabId, 'window.location.href');
  const pageTitle = await exec(tabId, 'document.title');
  steps.push({ step: 'post_login', url: finalUrl, title: pageTitle });

  // Check for error messages
  const errorCheck = await exec(tabId, `
    (function() {
      // Look for error messages on the page
      const errorTexts = [];
      const allText = document.body.innerText;

      if (allText.includes('Sorry, your password was incorrect')) {
        errorTexts.push('wrong_password');
      }
      if (allText.includes("username you entered doesn't belong")) {
        errorTexts.push('wrong_username');
      }
      if (allText.includes('suspicious login attempt') || allText.includes('challenge')) {
        errorTexts.push('challenge_required');
      }
      if (allText.includes('Verify') || allText.includes('confirm')) {
        errorTexts.push('verification_required');
      }

      return {
        errors: errorTexts,
        pageSnippet: allText.substring(0, 500),
      };
    })()
  `);
  steps.push({ step: 'error_check', ...errorCheck });

  // Determine if login succeeded
  const loggedIn = !finalUrl.includes('/accounts/login') &&
                   !finalUrl.includes('/challenge') &&
                   errorCheck.errors.length === 0;

  // Step 13: Handle "Save Login Info" dialog if present
  if (loggedIn) {
    await sleep(2000);
    try {
      await exec(tabId, `
        (function() {
          const buttons = document.querySelectorAll('button');
          for (const btn of buttons) {
            const text = btn.textContent.toLowerCase();
            if (text.includes('not now') || text.includes('save info')) {
              btn.click();
              return { dismissed: text };
            }
          }
          return { dismissed: null };
        })()
      `);
    } catch (e) {
      // Dialog may not appear
    }

    // Handle "Turn on Notifications" dialog
    await sleep(1500);
    try {
      await exec(tabId, `
        (function() {
          const buttons = document.querySelectorAll('button');
          for (const btn of buttons) {
            const text = btn.textContent.toLowerCase();
            if (text.includes('not now')) {
              btn.click();
              return { dismissed: 'notifications' };
            }
          }
          return { dismissed: null };
        })()
      `);
    } catch (e) {
      // Dialog may not appear
    }
  }

  // Take a screenshot for verification
  let screenshot = null;
  try {
    const ssResult = await chromeBridge.captureTab();
    screenshot = ssResult.screenshot; // base64 data URL
  } catch (e) {
    // Screenshot might fail if tab is not active
  }

  return {
    success: loggedIn,
    tabId,
    finalUrl,
    steps,
    errors: errorCheck.errors,
    screenshot,
  };
}

/**
 * Create a post on Instagram using the real Chrome browser.
 * Uses the mobile web interface trick or the desktop "Create" button.
 */
async function createPost(tabId, imagePath, caption) {
  const steps = [];

  // Step 1: Navigate to Instagram home (need to be logged in)
  await chromeBridge.navigateTab(tabId, 'https://www.instagram.com/');
  await sleep(3000);

  const currentUrl = await exec(tabId, 'window.location.href');
  if (currentUrl.includes('/accounts/login')) {
    throw new Error('Not logged in. Please login first.');
  }
  steps.push({ step: 'on_home_page', url: currentUrl });

  // Step 2: Click the "Create" / "New post" button (+ icon in the sidebar)
  const createClicked = await exec(tabId, `
    (function() {
      // Look for the create/new post button in the sidebar
      // Instagram uses SVG icons, so we look for the right aria-label or nearby text
      const selectors = [
        'a[href="/create/style/"]',
        'a[href="/create/select/"]',
        'svg[aria-label="New post"]',
        'svg[aria-label="New Post"]',
        '[aria-label="New post"]',
        '[aria-label="New Post"]',
        '[aria-label="Create"]',
      ];

      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el) {
          // Click the element or its closest interactive parent
          const clickTarget = el.closest('a') || el.closest('div[role="button"]') || el.closest('button') || el;
          clickTarget.click();
          return { clicked: true, selector: sel };
        }
      }

      // Fallback: look by text content in sidebar
      const allLinks = document.querySelectorAll('a, div[role="button"], span');
      for (const el of allLinks) {
        const text = el.textContent.trim().toLowerCase();
        if (text === 'create' || text === 'new post') {
          el.click();
          return { clicked: true, method: 'text_match', text: text };
        }
      }

      return { clicked: false, error: 'Create button not found' };
    })()
  `);
  steps.push({ step: 'create_clicked', ...createClicked });

  if (!createClicked.clicked) {
    // Try alternative: navigate directly to create URL
    await chromeBridge.navigateTab(tabId, 'https://www.instagram.com/create/style/');
    await sleep(2000);
    steps.push({ step: 'navigated_to_create_url' });
  }

  await sleep(2000);

  // Step 3: The "Create new post" dialog should appear
  // We need to trigger the file input to upload our image
  // Instagram uses a hidden file input that we can trigger programmatically

  // First, check if the dialog appeared
  const dialogCheck = await exec(tabId, `
    (function() {
      const text = document.body.innerText;
      const hasDialog = text.includes('Create new post') ||
                       text.includes('Drag photos') ||
                       text.includes('Select from computer') ||
                       text.includes('select from');
      return {
        dialogVisible: hasDialog,
        pageSnippet: text.substring(0, 1000),
      };
    })()
  `);
  steps.push({ step: 'dialog_check', ...dialogCheck });

  // Step 4: Read the image file and inject it into the file input
  // We need to convert the image to a data URL, create a File object, and set it on the input
  const imageBase64 = fs.readFileSync(imagePath).toString('base64');
  const ext = path.extname(imagePath).toLowerCase();
  const mimeType = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';

  // Inject the image via file input
  const uploadResult = await exec(tabId, `
    (function() {
      // Find the file input (Instagram hides it)
      let fileInput = document.querySelector('input[type="file"]');

      if (!fileInput) {
        // Try clicking "Select from computer" button first
        const buttons = document.querySelectorAll('button');
        for (const btn of buttons) {
          const text = btn.textContent.toLowerCase();
          if (text.includes('select from computer') || text.includes('select from')) {
            // Don't click - we'll handle the file input directly
            break;
          }
        }

        // Re-check for file input
        fileInput = document.querySelector('input[type="file"]');
      }

      if (!fileInput) {
        return { error: 'No file input found on page' };
      }

      // Create a File from base64
      const base64 = '${imageBase64}';
      const binaryStr = atob(base64);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: '${mimeType}' });
      const file = new File([blob], 'post.${ext.replace('.', '')}', { type: '${mimeType}' });

      // Create a DataTransfer to set files on the input
      const dt = new DataTransfer();
      dt.items.add(file);
      fileInput.files = dt.files;

      // Dispatch change event
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));

      return { uploaded: true, fileName: file.name, fileSize: file.size };
    })()
  `);
  steps.push({ step: 'image_uploaded', ...uploadResult });

  if (uploadResult.error) {
    // Take screenshot for debugging
    const ss = await chromeBridge.captureTab();
    return { success: false, steps, screenshot: ss.screenshot, error: uploadResult.error };
  }

  // Step 5: Wait for image to load in the editor
  await sleep(3000);

  // Step 6: Click "Next" to go to filters/edit
  const nextClicked1 = await exec(tabId, `
    (function() {
      const buttons = document.querySelectorAll('button, div[role="button"]');
      for (const btn of buttons) {
        const text = btn.textContent.trim().toLowerCase();
        if (text === 'next') {
          btn.click();
          return { clicked: true, text: 'next' };
        }
      }
      return { clicked: false };
    })()
  `);
  steps.push({ step: 'next_1_clicked', ...nextClicked1 });

  await sleep(2000);

  // Step 7: Click "Next" again to go to caption screen
  const nextClicked2 = await exec(tabId, `
    (function() {
      const buttons = document.querySelectorAll('button, div[role="button"]');
      for (const btn of buttons) {
        const text = btn.textContent.trim().toLowerCase();
        if (text === 'next') {
          btn.click();
          return { clicked: true, text: 'next' };
        }
      }
      return { clicked: false };
    })()
  `);
  steps.push({ step: 'next_2_clicked', ...nextClicked2 });

  await sleep(2000);

  // Step 8: Add caption
  if (caption) {
    const captionResult = await exec(tabId, `
      (function() {
        // Find the caption textarea/contenteditable
        const selectors = [
          'textarea[aria-label="Write a caption..."]',
          'textarea[aria-label="Write a caption"]',
          'div[aria-label="Write a caption..."]',
          'div[aria-label="Write a caption"]',
          'div[contenteditable="true"]',
          'textarea[placeholder*="caption"]',
          'textarea',
        ];

        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (el) {
            el.focus();
            el.click();

            if (el.tagName === 'TEXTAREA') {
              const nativeSetter = Object.getOwnPropertyDescriptor(
                window.HTMLTextAreaElement.prototype, 'value'
              ).set;
              nativeSetter.call(el, '${caption.replace(/'/g, "\\'").replace(/\n/g, "\\n")}');
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            } else {
              // contenteditable div
              el.textContent = '${caption.replace(/'/g, "\\'").replace(/\n/g, "\\n")}';
              el.dispatchEvent(new Event('input', { bubbles: true }));
            }

            return { captionSet: true, selector: sel };
          }
        }
        return { captionSet: false, error: 'Caption field not found' };
      })()
    `);
    steps.push({ step: 'caption_set', ...captionResult });
  }

  await sleep(1000);

  // Step 9: Click "Share" to publish
  const shareClicked = await exec(tabId, `
    (function() {
      const buttons = document.querySelectorAll('button, div[role="button"]');
      for (const btn of buttons) {
        const text = btn.textContent.trim().toLowerCase();
        if (text === 'share' || text === 'post') {
          btn.click();
          return { clicked: true, text: text };
        }
      }
      return { clicked: false };
    })()
  `);
  steps.push({ step: 'share_clicked', ...shareClicked });

  // Step 10: Wait for post to be published
  await sleep(8000);

  // Step 11: Check result
  const finalCheck = await exec(tabId, `
    (function() {
      const text = document.body.innerText;
      const shared = text.includes('Your post has been shared') ||
                    text.includes('Post shared') ||
                    !text.includes('Create new post');
      return {
        shared: shared,
        url: window.location.href,
        pageSnippet: text.substring(0, 500),
      };
    })()
  `);
  steps.push({ step: 'final_check', ...finalCheck });

  // Take final screenshot
  let screenshot = null;
  try {
    const ss = await chromeBridge.captureTab();
    screenshot = ss.screenshot;
  } catch (e) {}

  return {
    success: finalCheck.shared || shareClicked.clicked,
    steps,
    screenshot,
  };
}

/**
 * Take a screenshot of the current Chrome tab
 */
async function screenshot() {
  const result = await chromeBridge.captureTab();
  return result;
}

/**
 * Get page info from a tab
 */
async function getPageInfo(tabId) {
  return exec(tabId, `
    (function() {
      return {
        url: window.location.href,
        title: document.title,
        text: document.body.innerText.substring(0, 5000),
      };
    })()
  `);
}

/**
 * Like a post on Instagram
 */
async function likePost(tabId, postUrl) {
  if (postUrl) {
    await chromeBridge.navigateTab(tabId, postUrl);
    await sleep(3000);
  }

  return exec(tabId, `
    (function() {
      // Find the like button (heart icon)
      const selectors = [
        'svg[aria-label="Like"]',
        '[aria-label="Like"]',
        'span[class*="like"] svg',
      ];

      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el) {
          const clickTarget = el.closest('button') || el.closest('div[role="button"]') || el;
          clickTarget.click();
          return { liked: true, selector: sel };
        }
      }

      // Check if already liked
      const unlikeBtn = document.querySelector('svg[aria-label="Unlike"]') || document.querySelector('[aria-label="Unlike"]');
      if (unlikeBtn) {
        return { liked: false, alreadyLiked: true };
      }

      return { liked: false, error: 'Like button not found' };
    })()
  `);
}

/**
 * Follow a user on Instagram
 */
async function followUser(tabId, profileUrl) {
  if (profileUrl) {
    await chromeBridge.navigateTab(tabId, profileUrl);
    await sleep(3000);
  }

  return exec(tabId, `
    (function() {
      const buttons = document.querySelectorAll('button');
      for (const btn of buttons) {
        const text = btn.textContent.trim().toLowerCase();
        if (text === 'follow') {
          btn.click();
          return { followed: true };
        }
        if (text === 'following' || text === 'requested') {
          return { followed: false, alreadyFollowing: true };
        }
      }
      return { followed: false, error: 'Follow button not found' };
    })()
  `);
}

/**
 * Comment on a post
 */
async function commentOnPost(tabId, postUrl, commentText) {
  if (postUrl) {
    await chromeBridge.navigateTab(tabId, postUrl);
    await sleep(3000);
  }

  // Click on the comment icon/area
  await exec(tabId, `
    (function() {
      const commentIcon = document.querySelector('svg[aria-label="Comment"]') ||
                          document.querySelector('[aria-label="Comment"]');
      if (commentIcon) {
        const clickTarget = commentIcon.closest('button') || commentIcon;
        clickTarget.click();
      }
      return true;
    })()
  `);

  await sleep(1000);

  // Type the comment
  const commentResult = await exec(tabId, `
    (function() {
      const selectors = [
        'textarea[aria-label="Add a comment…"]',
        'textarea[aria-label="Add a comment..."]',
        'textarea[placeholder*="comment"]',
        'textarea',
      ];

      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el) {
          el.focus();
          el.click();
          const nativeSetter = Object.getOwnPropertyDescriptor(
            window.HTMLTextAreaElement.prototype, 'value'
          ).set;
          nativeSetter.call(el, '${commentText.replace(/'/g, "\\'").replace(/\n/g, "\\n")}');
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { typed: true, selector: sel };
        }
      }
      return { typed: false, error: 'Comment field not found' };
    })()
  `);

  await sleep(500);

  // Click Post button
  const postResult = await exec(tabId, `
    (function() {
      const buttons = document.querySelectorAll('button, div[role="button"]');
      for (const btn of buttons) {
        const text = btn.textContent.trim().toLowerCase();
        if (text === 'post') {
          btn.click();
          return { posted: true };
        }
      }
      return { posted: false, error: 'Post button not found' };
    })()
  `);

  return { comment: commentResult, post: postResult };
}

module.exports = {
  login,
  createPost,
  screenshot,
  getPageInfo,
  likePost,
  followUser,
  commentOnPost,
};
