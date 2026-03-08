/**
 * Instagram Actions
 *
 * Browser-based Instagram automation actions.
 * Each action acquires an isolated browser context from the pool,
 * performs the action with human-like behavior, then releases.
 *
 * Uses mobile web (instagram.com) to mimic phone usage.
 */

const pool = require('../browser-pool');
const accountManager = require('../account-manager');
const path = require('path');
const fs = require('fs/promises');

const INSTAGRAM_URL = 'https://www.instagram.com';
const UPLOADS_DIR = path.join(process.env.HOME, '.capy-bridge', 'uploads');

// Human-like delays
function humanDelay(min = 500, max = 2000) {
  return new Promise(r => setTimeout(r, min + Math.random() * (max - min)));
}

// Random scroll to simulate reading
async function humanScroll(page) {
  const amount = 100 + Math.random() * 400;
  await page.mouse.wheel(0, amount);
  await humanDelay(300, 800);
}

// Ensure logged in, login if not
async function ensureLoggedIn(accountId) {
  const account = await accountManager.get(accountId);
  if (!account) throw new Error(`Account not found: ${accountId}`);

  const entry = await pool.acquire(accountId, {
    proxy: account.proxy,
  });

  const { page } = entry;

  // Check if already on Instagram and logged in
  const currentUrl = page.url();
  if (!currentUrl.includes('instagram.com')) {
    await page.goto(INSTAGRAM_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await humanDelay(2000, 4000);
  }

  // Check for login page indicators
  const loginButton = await page.$('button[type="submit"]');
  const usernameInput = await page.$('input[name="username"]');

  if (usernameInput && loginButton) {
    // Need to login
    console.log(`[Instagram] Logging in: ${account.username}`);

    await page.fill('input[name="username"]', account.username);
    await humanDelay(500, 1500);
    await page.fill('input[name="password"]', account.password);
    await humanDelay(500, 1000);
    await page.click('button[type="submit"]');

    // Wait for navigation
    await page.waitForNavigation({ timeout: 30000 }).catch(() => {});
    await humanDelay(3000, 5000);

    // Dismiss "Save login info?" dialog if present
    const notNowButtons = await page.$$('text=Not Now');
    for (const btn of notNowButtons) {
      try { await btn.click(); } catch {}
      await humanDelay(1000, 2000);
    }

    // Dismiss "Turn on notifications?" dialog
    const notNow2 = await page.$$('text=Not Now');
    for (const btn of notNow2) {
      try { await btn.click(); } catch {}
    }

    await accountManager.update(accountId, { loggedIn: true });
    console.log(`[Instagram] Logged in: ${account.username}`);
  }

  return entry;
}

// --- ACTIONS ---

// Like a post by URL or from feed
async function likePost(accountId, params = {}) {
  const entry = await ensureLoggedIn(accountId);
  const { page } = entry;

  try {
    if (params.url) {
      await page.goto(params.url, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await humanDelay(2000, 3000);
    }

    // Find the like button (heart icon that's not filled)
    const likeButton = await page.$('svg[aria-label="Like"]');
    if (likeButton) {
      const parent = await likeButton.evaluateHandle(el => el.closest('button') || el.parentElement);
      await parent.click();
      await humanDelay(500, 1500);
      return { liked: true, url: params.url || 'feed' };
    }

    return { liked: false, reason: 'Like button not found or already liked' };
  } finally {
    await pool.release(accountId);
  }
}

// Follow a user
async function followUser(accountId, params = {}) {
  const entry = await ensureLoggedIn(accountId);
  const { page } = entry;

  try {
    const { username, url } = params;
    const profileUrl = url || `${INSTAGRAM_URL}/${username}/`;

    await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await humanDelay(2000, 4000);
    await humanScroll(page);

    // Find Follow button
    const followButton = await page.$('button:has-text("Follow")');
    if (followButton) {
      const text = await followButton.textContent();
      if (text.trim() === 'Follow') {
        await followButton.click();
        await humanDelay(1000, 2000);
        return { followed: true, username };
      }
      return { followed: false, reason: 'Already following' };
    }

    return { followed: false, reason: 'Follow button not found' };
  } finally {
    await pool.release(accountId);
  }
}

// Unfollow a user
async function unfollowUser(accountId, params = {}) {
  const entry = await ensureLoggedIn(accountId);
  const { page } = entry;

  try {
    const { username } = params;
    await page.goto(`${INSTAGRAM_URL}/${username}/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await humanDelay(2000, 3000);

    // Find Following/Requested button
    const followingBtn = await page.$('button:has-text("Following")');
    if (followingBtn) {
      await followingBtn.click();
      await humanDelay(1000, 2000);

      // Confirm unfollow
      const unfollowBtn = await page.$('button:has-text("Unfollow")');
      if (unfollowBtn) {
        await unfollowBtn.click();
        await humanDelay(500, 1500);
        return { unfollowed: true, username };
      }
    }

    return { unfollowed: false, reason: 'Could not find unfollow option' };
  } finally {
    await pool.release(accountId);
  }
}

// Comment on a post
async function commentPost(accountId, params = {}) {
  const entry = await ensureLoggedIn(accountId);
  const { page } = entry;

  try {
    const { url, comment } = params;
    if (!comment) throw new Error('comment text required');

    if (url) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await humanDelay(2000, 3000);
    }

    // Find comment textarea
    const commentArea = await page.$('textarea[aria-label="Add a comment…"]');
    if (!commentArea) {
      // Try clicking "Add a comment" first
      const addComment = await page.$('text=Add a comment');
      if (addComment) await addComment.click();
      await humanDelay(500, 1000);
    }

    const textarea = await page.$('textarea');
    if (textarea) {
      await textarea.click();
      await humanDelay(300, 600);

      // Type slowly like a human
      for (const char of comment) {
        await page.keyboard.type(char, { delay: 50 + Math.random() * 100 });
      }
      await humanDelay(500, 1500);

      // Post comment
      const postBtn = await page.$('button:has-text("Post")');
      if (postBtn) {
        await postBtn.click();
        await humanDelay(1000, 2000);
        return { commented: true, comment, url };
      }
    }

    return { commented: false, reason: 'Comment input not found' };
  } finally {
    await pool.release(accountId);
  }
}

// Send a DM
async function sendDM(accountId, params = {}) {
  const entry = await ensureLoggedIn(accountId);
  const { page } = entry;

  try {
    const { username, message } = params;
    if (!username || !message) throw new Error('username and message required');

    await page.goto(`${INSTAGRAM_URL}/direct/new/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await humanDelay(2000, 3000);

    // Search for user
    const searchInput = await page.$('input[name="queryBox"]');
    if (searchInput) {
      await searchInput.fill(username);
      await humanDelay(1500, 2500);

      // Click on the user result
      const userResult = await page.$(`text=${username}`);
      if (userResult) {
        await userResult.click();
        await humanDelay(500, 1000);

        // Click Next/Chat
        const nextBtn = await page.$('button:has-text("Next")') || await page.$('button:has-text("Chat")');
        if (nextBtn) {
          await nextBtn.click();
          await humanDelay(1500, 2500);
        }
      }
    }

    // Type message
    const msgInput = await page.$('textarea[placeholder="Message..."]');
    if (msgInput) {
      await msgInput.click();
      for (const char of message) {
        await page.keyboard.type(char, { delay: 30 + Math.random() * 80 });
      }
      await humanDelay(500, 1000);

      // Send
      const sendBtn = await page.$('button:has-text("Send")');
      if (sendBtn) {
        await sendBtn.click();
        await humanDelay(1000, 2000);
        return { sent: true, username, message };
      }
    }

    return { sent: false, reason: 'Could not find message input' };
  } finally {
    await pool.release(accountId);
  }
}

// Get profile stats
async function getProfileStats(accountId, params = {}) {
  const entry = await ensureLoggedIn(accountId);
  const { page } = entry;

  try {
    const username = params.username || (await accountManager.get(accountId)).username;
    await page.goto(`${INSTAGRAM_URL}/${username}/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await humanDelay(2000, 3000);

    // Extract stats from the profile page
    const stats = await page.evaluate(() => {
      const metas = document.querySelectorAll('meta[property="og:description"]');
      for (const meta of metas) {
        const content = meta.getAttribute('content') || '';
        const match = content.match(/([\d,.]+)\s*Followers.*?([\d,.]+)\s*Following.*?([\d,.]+)\s*Posts/i);
        if (match) {
          return {
            followers: match[1].replace(/,/g, ''),
            following: match[2].replace(/,/g, ''),
            posts: match[3].replace(/,/g, ''),
          };
        }
      }

      // Fallback: try to parse from page content
      const spans = document.querySelectorAll('span');
      const numbers = {};
      spans.forEach(s => {
        const title = s.getAttribute('title');
        if (title && /^\d/.test(title)) {
          const parent = s.closest('a') || s.closest('li');
          if (parent) {
            const text = parent.textContent.toLowerCase();
            if (text.includes('follower')) numbers.followers = title;
            else if (text.includes('following')) numbers.following = title;
            else if (text.includes('post')) numbers.posts = title;
          }
        }
      });
      return numbers;
    });

    // Update account stats
    if (stats.followers) {
      await accountManager.update(accountId, {
        stats: {
          followers: parseInt(stats.followers) || 0,
          following: parseInt(stats.following) || 0,
          posts: parseInt(stats.posts) || 0,
        },
      });
    }

    return { username, stats };
  } finally {
    await pool.release(accountId);
  }
}

// Scroll feed and like/interact
async function browseFeed(accountId, params = {}) {
  const entry = await ensureLoggedIn(accountId);
  const { page } = entry;
  const maxActions = params.maxLikes || 5;
  let liked = 0;

  try {
    await page.goto(INSTAGRAM_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await humanDelay(3000, 5000);

    for (let i = 0; i < maxActions * 3 && liked < maxActions; i++) {
      // Scroll
      await humanScroll(page);
      await humanDelay(1000, 3000);

      // Try to like a post
      const likeButtons = await page.$$('svg[aria-label="Like"]');
      for (const btn of likeButtons) {
        if (liked >= maxActions) break;

        // Random chance to like (60%)
        if (Math.random() > 0.6) continue;

        try {
          const parent = await btn.evaluateHandle(el => el.closest('button') || el.parentElement);
          await parent.click();
          liked++;
          await humanDelay(1000, 3000);
        } catch {}
      }

      await humanScroll(page);
    }

    return { browsed: true, liked };
  } finally {
    await pool.release(accountId);
  }
}

// Explore and interact with posts in a hashtag
async function exploreHashtag(accountId, params = {}) {
  const entry = await ensureLoggedIn(accountId);
  const { page } = entry;

  try {
    const { hashtag, maxLikes = 5 } = params;
    if (!hashtag) throw new Error('hashtag required');

    const tag = hashtag.replace('#', '');
    await page.goto(`${INSTAGRAM_URL}/explore/tags/${tag}/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await humanDelay(3000, 5000);

    let liked = 0;
    // Click on recent posts
    const posts = await page.$$('article a[href*="/p/"]');
    const toVisit = posts.slice(0, maxLikes + 3); // Visit a few extra

    for (const postLink of toVisit) {
      if (liked >= maxLikes) break;

      try {
        await postLink.click();
        await humanDelay(2000, 4000);

        // Like
        const likeBtn = await page.$('svg[aria-label="Like"]');
        if (likeBtn && Math.random() > 0.3) {
          const parent = await likeBtn.evaluateHandle(el => el.closest('button') || el.parentElement);
          await parent.click();
          liked++;
          await humanDelay(1000, 2000);
        }

        // Close modal / go back
        await page.keyboard.press('Escape');
        await humanDelay(1000, 2000);
      } catch {}
    }

    return { hashtag: tag, liked };
  } finally {
    await pool.release(accountId);
  }
}

// Take a screenshot of current state (for debugging/monitoring)
async function screenshot(accountId) {
  const entry = await ensureLoggedIn(accountId);
  const { page } = entry;

  try {
    const dir = path.join(process.env.HOME, '.capy-bridge', 'screenshots');
    await fs.mkdir(dir, { recursive: true });
    const filepath = path.join(dir, `${accountId}_${Date.now()}.png`);
    await page.screenshot({ path: filepath });

    const data = await fs.readFile(filepath);
    return { path: filepath, base64: data.toString('base64') };
  } finally {
    await pool.release(accountId);
  }
}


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

module.exports = {
  ensureLoggedIn,
  likePost,
  followUser,
  unfollowUser,
  commentPost,
  sendDM,
  getProfileStats,
  browseFeed,
  exploreHashtag,
  screenshot,
  createPost,
};
