const tikJsonToB2 = (function () {
  'use strict';

  const USER_ID_PATH = ['Profile And Settings', 'Profile Info', 'ProfileMap', 'userName'];

  function parseJSON(input) {
    if (input === null || input === undefined) throw new Error('input is null or undefined');
    if (typeof input === 'object') return input;
    if (typeof input !== 'string') throw new Error('input must be a JSON string or object');
    const t = input.trim();
    if (!t) throw new Error('input is empty');
    return JSON.parse(t);
  }

  function extractVideoList(input) {
    const p = parseJSON(input);
    if (Array.isArray(p)) return p;
    const l = p && p.Post && p.Post.Posts && p.Post.Posts.VideoList;
    if (Array.isArray(l)) return l;
    throw new Error('"Post.Posts.VideoList" not found or not an array');
  }

  function sortByLikes(input) {
    return extractVideoList(input).slice().sort(
      (a, b) => (Number(b.Likes) || 0) - (Number(a.Likes) || 0)
    );
  }

  function getUserId(input) {
    let cur;
    try { cur = parseJSON(input); } catch { return null; }
    for (const key of USER_ID_PATH) {
      if (cur === null || cur === undefined) return null;
      if (typeof cur !== 'object' || Array.isArray(cur)) return null;
      if (!Object.prototype.hasOwnProperty.call(cur, key)) return null;
      cur = cur[key];
    }
    return (typeof cur === 'string' || typeof cur === 'number') ? String(cur) : null;
  }

  function validateUrlExpiration(url) {
  try {
    // Parse the URL
    const parsedUrl = new URL(url);
    
    // Get the x-expires parameter (Unix timestamp in seconds)
    const expiresParam = parsedUrl.searchParams.get('x-expires');
    
    if (!expiresParam) {
      return { status: 'no-expiration', daysDifference: null };
    }
    
    const expirationTimestamp = parseInt(expiresParam, 10);
    
    if (isNaN(expirationTimestamp)) {
      return { status: 'invalid-expiration', daysDifference: null };
    }
    
    // Convert expiration to milliseconds and create date objects
    const expirationDate = new Date(expirationTimestamp * 1000);
    const now = new Date();
    
    // Normalize both dates to midnight (start of day) for accurate day diff
    const startOfExpiration = new Date(
      expirationDate.getFullYear(),
      expirationDate.getMonth(),
      expirationDate.getDate()
    );
    const startOfToday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate()
    );
    
    // Calculate difference in days
    const msPerDay = 24 * 60 * 60 * 1000;
    const daysDifference = Math.round(
      (startOfExpiration - startOfToday) / msPerDay
    );
    
    // Determine status
    let status;
    if (daysDifference < 0) {
      status = 'expired';
    } else if (daysDifference === 0) {
      status = 'to expire today';
    } else {
      status = 'not expired';
    }
    
    return {
      status,
      daysDifference,          // negative = expired, 0 = today, positive = days remaining
      expirationDate: expirationDate.toISOString(),
    };
  } catch (error) {
    return { status: 'invalid-url', daysDifference: null, error: error.message };
  }
}

  function countValidUrls(urls) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const msPerDay = 24 * 60 * 60 * 1000;

  return urls.reduce((count, url) => {
    try {
      const expires = parseInt(new URL(url).searchParams.get('x-expires'), 10);
      if (isNaN(expires)) return count;

      const exp = new Date(expires * 1000);
      const startOfExp = new Date(exp.getFullYear(), exp.getMonth(), exp.getDate());
      const daysDiff = Math.round((startOfExp - startOfToday) / msPerDay);

      return daysDiff >= 0 ? count + 1 : count;
    } catch {
      return count;
    }
  }, 0);
}
  
  function dateToKeyStamp(dateStr) {
    if (typeof dateStr !== 'string') return null;
    const digits = dateStr.replace(/\D/g, '');
    return /^\d{14}$/.test(digits) ? digits : null;
  }

  function buildFileKey(userId, dateStr) {
    if (typeof userId !== 'string' || !userId) return null;
    const stamp = dateToKeyStamp(dateStr);
    return stamp === null ? null : `${userId}_${stamp}`;
  }
  
  function transformPost(post, userId) {
    return {
      user_id:     userId,
      file_key:    buildFileKey(userId, post.Date),
      WhoCanView:  post.WhoCanView  ?? null,
      likes:       Number(post.Likes) || 0,
      date_posted: post.Date        ?? null,
      video_cdn:   post.Link        ?? null,
      image_cdn:   post.CoverImage  ?? null,
    };
  }

  function transform(input, options) {
    const opts   = options || {};
    const strict = !!opts.strict;

    const userId = getUserId(input);
    if (!userId) {
      throw new Error(
        'user_id not found — expected at path ' + JSON.stringify(USER_ID_PATH)
      );
    }

    const posts = sortByLikes(input);
    const rows  = [];

    for (const post of posts) {
      const row = transformPost(post, userId);
      if (row.file_key === null) {
        if (strict) throw new Error('Invalid Date: ' + JSON.stringify(post.Date));
        continue;
      }
      rows.push(row);
    }

    return rows;
  }

  return { transform };
})();
window.tikJsonToB2 = tikJsonToB2;
