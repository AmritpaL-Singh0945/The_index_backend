const LEETCODE_GRAPHQL = 'https://leetcode.com/graphql';
const FETCH_TIMEOUT_MS = 6500;

function extractLeetCodeUsername(raw = '') {
  const clean = (raw || '').trim();
  if (!clean) return '';

  // Support pasting full URL like https://leetcode.com/u/username/ or https://leetcode.com/username/
  const urlMatch = clean.match(/leetcode\.com\/(?:u\/)?([a-zA-Z0-9_-]+)/i);
  if (urlMatch && urlMatch[1]) return urlMatch[1];

  return clean.replace(/^@+/, '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
}

const PROFILE_QUERY = `
  query userProfileAndRecent($username: String!) {
    matchedUser(username: $username) {
      username
      profile {
        ranking
      }
      submitStats {
        acSubmissionNum {
          difficulty
          count
        }
      }
    }
    userContestRanking(username: $username) {
      rating
    }
    recentAcSubmissionList(username: $username, limit: 5) {
      title
      titleSlug
      timestamp
    }
  }
`;

async function fetchLeetCodeStats(rawUsername) {
  const username = extractLeetCodeUsername(rawUsername);
  if (!username) {
    throw new Error('Please enter a valid LeetCode username.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(LEETCODE_GRAPHQL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Referer': 'https://leetcode.com'
      },
      body: JSON.stringify({
        query: PROFILE_QUERY,
        variables: { username }
      }),
      signal: controller.signal
    });

    if (!res.ok) {
      throw new Error(`LeetCode returned HTTP ${res.status}. Try again shortly.`);
    }

    const json = await res.json();
    const matched = json?.data?.matchedUser;
    if (!matched) {
      throw new Error(`LeetCode user "${username}" not found or profile is private.`);
    }

    const acList = matched.submitStats?.acSubmissionNum || [];
    const getCount = (diff) => {
      const found = acList.find((item) => item.difficulty === diff);
      return found ? Number(found.count) || 0 : 0;
    };

    const recentRaw = Array.isArray(json?.data?.recentAcSubmissionList)
      ? json.data.recentAcSubmissionList
      : [];

    const ratingRaw = json?.data?.userContestRanking?.rating;

    return {
      username: matched.username || username,
      stats: {
        totalSolved: getCount('All'),
        easySolved: getCount('Easy'),
        mediumSolved: getCount('Medium'),
        hardSolved: getCount('Hard'),
        ranking: Number(matched.profile?.ranking) || 0,
        contestRating: ratingRaw ? Math.round(Number(ratingRaw)) : 0,
        recentSolved: recentRaw.slice(0, 5).map((r) => ({
          title: r.title || '',
          titleSlug: r.titleSlug || '',
          timestamp: String(r.timestamp || '')
        })),
        updatedAt: new Date()
      }
    };
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('LeetCode request timed out. Please try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  extractLeetCodeUsername,
  fetchLeetCodeStats
};
