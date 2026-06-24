require('dotenv').config();
const express = require('express');
const cors = require('cors');
const puppeteer = require('puppeteer');
const { createClient } = require('@supabase/supabase-js');

// ── CONFIG ──────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const CHECK_INTERVAL_MIN = parseInt(process.env.CHECK_INTERVAL_MIN || '10');

const app = express();
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

app.use(express.json());
app.use(cors());

// Wegwerf-Accounts (aus Env-Vars)
const IG_ACCOUNTS = [
  { username: process.env.IG_USER_1, password: process.env.IG_PASS_1 },
  { username: process.env.IG_USER_2, password: process.env.IG_PASS_2 },
  { username: process.env.IG_USER_3, password: process.env.IG_PASS_3 },
  { username: process.env.IG_USER_4, password: process.env.IG_PASS_4 },
  { username: process.env.IG_USER_5, password: process.env.IG_PASS_5 },
  { username: process.env.IG_USER_6, password: process.env.IG_PASS_6 },
].filter(a => a.username && a.password);

let currentAccountIndex = 0;

function getNextAccount() {
  if (!IG_ACCOUNTS.length) return null;
  const acc = IG_ACCOUNTS[currentAccountIndex % IG_ACCOUNTS.length];
  currentAccountIndex++;
  return acc;
}

// ── INSTAGRAM SCRAPER ────────────────────────────────────
async function getFollowersFromInstagram(targetUsername, igCredentials) {
  console.log(`[Scraper] Checking followers of @${targetUsername}...`);

  let browser;
  try {
    browser = await puppeteer.launch({
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-blink-features=AutomationControlled',
        '--disable-gpu',
      ],
    });

    const page = await browser.newPage();
    await page.setUserAgent(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15'
    );

    // 1. Login
    console.log(`[Login] Logging in as @${igCredentials.username}...`);
    await page.goto('https://www.instagram.com/accounts/login/', { waitUntil: 'networkidle2', timeout: 20000 });
    await page.waitForSelector('input[name="username"]', { timeout: 10000 });

    await page.type('input[name="username"]', igCredentials.username, { delay: 80 });
    await page.type('input[name="password"]', igCredentials.password, { delay: 80 });
    await page.click('button[type="submit"]');

    try {
      await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 });
    } catch {
      console.warn('[Login] Navigation timeout, proceeding...');
    }

    // Skip "Save Login Info?" dialog
    try {
      await page.waitForTimeout(2000);
      const notNowBtn = await page.$('button');
      if (notNowBtn) await notNowBtn.click();
    } catch {}

    // 2. Gehe zum Ziel-Profil Follower
    console.log(`[Nav] Opening followers for @${targetUsername}...`);
    await page.goto(`https://www.instagram.com/${targetUsername}/followers/`, {
      waitUntil: 'domcontentloaded',
      timeout: 20000,
    });

    await page.waitForTimeout(2000);

    // 3. Scrape Follower aus dem Dialog
    let followers = await page.evaluate(() => {
      const usernames = new Set();
      const links = document.querySelectorAll('a[href*="/"]');
      
      links.forEach(link => {
        const href = link.getAttribute('href');
        if (href) {
          const match = href.match(/^\/([a-zA-Z0-9._]+)\/?$/);
          if (match && !['explore', 'reels', 'direct', 'stories', 'accounts'].includes(match[1])) {
            usernames.add(match[1]);
          }
        }
      });
      return Array.from(usernames).slice(0, 50);
    });

    // Scroll im Dialog um mehr zu laden
    for (let i = 0; i < 3; i++) {
      await page.evaluate(() => {
        const dialog = document.querySelector('div[role="dialog"]');
        if (dialog) dialog.scrollTop = dialog.scrollHeight;
      });
      await page.waitForTimeout(1000);

      const newFollowers = await page.evaluate(() => {
        const usernames = new Set();
        const links = document.querySelectorAll('a[href*="/"]');
        links.forEach(link => {
          const href = link.getAttribute('href');
          if (href) {
            const match = href.match(/^\/([a-zA-Z0-9._]+)\/?$/);
            if (match && !['explore', 'reels', 'direct', 'stories', 'accounts'].includes(match[1])) {
              usernames.add(match[1]);
            }
          }
        });
        return Array.from(usernames).slice(0, 50);
      });

      followers = newFollowers;
    }

    console.log(`[Scraper] Found ${followers.length} followers for @${targetUsername}`);
    return followers;

  } catch (err) {
    console.error(`[Scraper] Error for @${targetUsername}:`, err.message);
    return [];
  } finally {
    if (browser) await browser.close();
  }
}

// ── SAVE TO SUPABASE ────────────────────────────────────
async function processFollowers(targetAccount, newFollowers) {
  if (!newFollowers.length) {
    console.log(`[DB] No new followers for @${targetAccount}`);
    return 0;
  }

  let inserted = 0;

  for (const username of newFollowers) {
    try {
      const { error } = await supabase
        .from('tracker_followers')
        .upsert(
          { target_account: targetAccount, username, status: 'new', updated_at: new Date().toISOString() },
          { onConflict: 'target_account,username' }
        );

      if (!error) inserted++;
    } catch (err) {
      console.error(`[DB] Error saving ${username}:`, err.message);
    }
  }

  console.log(`[DB] ${inserted}/${newFollowers.length} followers saved for @${targetAccount}`);
  return inserted;
}

// ── API ENDPOINTS ───────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Get all accounts
app.get('/api/accounts', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('tracker_accounts')
      .select('*')
      .eq('active', true);

    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add account
app.post('/api/accounts', async (req, res) => {
  const { username } = req.body;
  if (!username) return res.status(400).json({ error: 'username required' });

  try {
    const { data, error } = await supabase
      .from('tracker_accounts')
      .insert({ username, active: true })
      .select();

    if (error) throw error;
    res.json(data[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get followers for account
app.get('/api/followers/:account', async (req, res) => {
  const { account } = req.params;

  try {
    const { data, error } = await supabase
      .from('tracker_followers')
      .select('*')
      .eq('target_account', account)
      .order('first_seen', { ascending: false });

    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update follower status
app.patch('/api/followers/:id', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  try {
    const { data, error } = await supabase
      .from('tracker_followers')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select();

    if (error) throw error;
    res.json(data[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete follower
app.delete('/api/followers/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const { error } = await supabase
      .from('tracker_followers')
      .delete()
      .eq('id', id);

    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual trigger check
app.post('/api/check', async (req, res) => {
  const { account } = req.body;
  if (!account) return res.status(400).json({ error: 'account required' });

  res.json({ status: 'check started', account });

  // Run async
  runSingleCheck(account).catch(err => console.error('[Check]', err));
});

// ── BACKGROUND CHECKER ──────────────────────────────────
async function runSingleCheck(targetAccount) {
  const credentials = getNextAccount();
  if (!credentials) {
    console.log('[Checker] No IG credentials available');
    return;
  }

  const followers = await getFollowersFromInstagram(targetAccount, credentials);
  await processFollowers(targetAccount, followers);
}

async function runAllChecks() {
  try {
    const { data: accounts, error } = await supabase
      .from('tracker_accounts')
      .select('username')
      .eq('active', true);

    if (error) {
      console.error('[Checker] Error loading accounts:', error.message);
      return;
    }

    if (!accounts || !accounts.length) {
      console.log('[Checker] No accounts to check');
      return;
    }

    console.log(`[Checker] Running checks for ${accounts.length} account(s)...`);

    for (const acc of accounts) {
      await runSingleCheck(acc.username);
      // Wait between accounts
      await new Promise(r => setTimeout(r, 12000 + Math.random() * 8000));
    }

    console.log('[Checker] All checks complete');
  } catch (err) {
    console.error('[Checker] Fatal error:', err);
  }
}

// ── START SERVER & BACKGROUND JOB ───────────────────────
app.listen(PORT, () => {
  console.log(`\n🎯 BettingLab Instagram Tracker`);
  console.log(`📡 Server running on port ${PORT}`);
  console.log(`⏱️  Check interval: ${CHECK_INTERVAL_MIN} minutes`);
  console.log(`👤 Available IG accounts: ${IG_ACCOUNTS.length}\n`);
});

// Run first check immediately
setTimeout(() => {
  console.log('[Checker] Starting initial check...');
  runAllChecks();
}, 3000);

// Schedule recurring checks
setInterval(() => {
  console.log(`[Checker] Running scheduled check (${new Date().toLocaleTimeString()})...`);
  runAllChecks();
}, CHECK_INTERVAL_MIN * 60 * 1000);

module.exports = app;
