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

  function countValidCoverImages(items, key = 'CoverImage') {
  if (!Array.isArray(items)) {
    throw new TypeError('Input must be an array of objects');
  }

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const msPerDay = 24 * 60 * 60 * 1000;

  const results = items.map((item, index) => {
    const url = item?.[key];

    if (!url || typeof url !== 'string') {
      return { index, url, status: 'missing-url', daysDifference: null, valid: false };
    }

    try {
      const expiresParam = new URL(url).searchParams.get('x-expires');

      if (!expiresParam) {
        return { index, url, status: 'no-expiration', daysDifference: null, valid: false };
      }

      const expirationTimestamp = parseInt(expiresParam, 10);
      if (isNaN(expirationTimestamp)) {
        return { index, url, status: 'invalid-expiration', daysDifference: null, valid: false };
      }

      const exp = new Date(expirationTimestamp * 1000);
      const startOfExp = new Date(exp.getFullYear(), exp.getMonth(), exp.getDate());
      const daysDifference = Math.round((startOfExp - startOfToday) / msPerDay);

      let status;
      if (daysDifference < 0) status = 'expired';
      else if (daysDifference === 0) status = 'to expire today';
      else status = 'not expired';

      const valid = daysDifference >= 0;

      return { index, url, status, daysDifference, valid };
    } catch (error) {
      return { index, url, status: 'invalid-url', daysDifference: null, valid: false, error: error.message };
    }
  });

  return {
    total: results.length,
    validCount: results.filter((r) => r.valid).length,
    expiredCount: results.filter((r) => r.status === 'expired').length,
    expiringTodayCount: results.filter((r) => r.status === 'to expire today').length,
    invalidCount: results.filter((r) =>
      ['invalid-url', 'no-expiration', 'invalid-expiration', 'missing-url'].includes(r.status)
    ).length,
    results,
  };
}

  function getValidCoverImageItems(items, key = 'CoverImage') {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const msPerDay = 24 * 60 * 60 * 1000;

  return items.filter((item) => {
    const url = item?.[key];
    if (!url || typeof url !== 'string') return false;
    try {
      const expires = parseInt(new URL(url).searchParams.get('x-expires'), 10);
      if (isNaN(expires)) return false;
      const exp = new Date(expires * 1000);
      const startOfExp = new Date(exp.getFullYear(), exp.getMonth(), exp.getDate());
      return Math.round((startOfExp - startOfToday) / msPerDay) >= 0;
    } catch {
      return false;
    }
  });
}

// const validItems = getValidCoverImageItems(data);
// console.log(validItems.length);

  function countValidItems(items) {
  if (!Array.isArray(items)) {
    throw new TypeError('Input must be an array of objects');
  }

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const msPerDay = 24 * 60 * 60 * 1000;

  // ---- Helper: extract expiration Date from a CoverImage URL ----
  function getCoverImageExpiry(url) {
    try {
      const expires = parseInt(new URL(url).searchParams.get('x-expires'), 10);
      return isNaN(expires) ? null : new Date(expires * 1000);
    } catch {
      return null;
    }
  }

  // ---- Helper: extract expiration Date from a Link (video) URL ----
  // The hex timestamp is the 2nd path segment after the domain:
  // https://video-my.tiktokv.com/<hash>/<hexExpiry>/tos-alisg-...
  function getLinkExpiry(url) {
    try {
      const { pathname } = new URL(url);
      const segments = pathname.split('/').filter(Boolean);
      // segments[0] = hash, segments[1] = hex expiry
      const hexSegment = segments[1];
      if (!hexSegment || !/^[0-9a-f]+$/i.test(hexSegment)) return null;
      const ts = parseInt(hexSegment, 16);
      // Sanity check: must look like a Unix timestamp in seconds (year > 2000)
      if (isNaN(ts) || ts < 946684800) return null;
      return new Date(ts * 1000);
    } catch {
      return null;
    }
  }

  // ---- Helper: classify an expiry Date ----
  function classify(expiry) {
    if (!expiry) return { status: 'no-expiration', daysDifference: null, valid: false };
    const startOfExp = new Date(expiry.getFullYear(), expiry.getMonth(), expiry.getDate());
    const daysDifference = Math.round((startOfExp - startOfToday) / msPerDay);
    let status;
    if (daysDifference < 0) status = 'expired';
    else if (daysDifference === 0) status = 'to expire today';
    else status = 'not expired';
    return { status, daysDifference, valid: daysDifference >= 0 };
  }

  const results = items.map((item, index) => {
    const coverImage = item?.CoverImage;
    const link = item?.Link;

    const coverResult = coverImage && typeof coverImage === 'string'
      ? classify(getCoverImageExpiry(coverImage))
      : { status: 'missing-url', daysDifference: null, valid: false };

    const linkResult = link && typeof link === 'string'
      ? classify(getLinkExpiry(link))
      : { status: 'missing-url', daysDifference: null, valid: false };

    // Both must be valid to consider the item fully valid
    const bothValid = coverResult.valid && linkResult.valid;

    return {
      index,
      coverImage: { url: coverImage ?? null, ...coverResult },
      link:       { url: link ?? null, ...linkResult },
      bothValid,
    };
  });

  return {
    total: results.length,
    validCoverImageCount: results.filter((r) => r.coverImage.valid).length,
    validLinkCount:       results.filter((r) => r.link.valid).length,
    fullyValidCount:      results.filter((r) => r.bothValid).length, // ⬅ both not expired
    results,
  };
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

  return { countValidItems, getValidCoverImageItems, transform };
})();
window.tikJsonToB2 = tikJsonToB2;
