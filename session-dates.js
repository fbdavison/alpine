// Works out when a session starts from its name, e.g.
//   "Wednesday December 10, 2025 6:00-8:30p (Friends & Family)"
//   "Thursday, December 12th, 2024 6:00 PM - 8:30 PM"
//
// Session times are wall-clock times at the church. Set EVENT_TIMEZONE (an
// IANA name such as America/Chicago) so the server reads them correctly even
// when it runs in another time zone (most hosts run in UTC). Without it, the
// server's own time zone is used.

const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
};

// Offset in ms of `timeZone` from UTC at the instant `date`.
function timeZoneOffset(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric'
  }).formatToParts(date);
  const get = type => parseInt(parts.find(p => p.type === type).value, 10);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - date.getTime();
}

function parseSessionStart(name, timeZone = process.env.EVENT_TIMEZONE) {
  if (!name) return null;
  const text = String(name);

  const monthMatch = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i);
  if (!monthMatch) return null;
  const month = MONTHS[monthMatch[1].toLowerCase()];
  const day = parseInt(monthMatch[2], 10);

  const yearMatch = text.match(/\b(20\d{2})\b/);
  const year = yearMatch ? parseInt(yearMatch[1], 10) : new Date().getFullYear();

  // First time is the start time. "6:00-8:30p" puts the am/pm marker after
  // the end time, so take the first marker after the start time.
  const timeMatch = text.match(/(\d{1,2}):(\d{2})\s*(am|pm|a|p)?\b/i);
  let hour = 0, minute = 0;
  if (timeMatch) {
    hour = parseInt(timeMatch[1], 10);
    minute = parseInt(timeMatch[2], 10);
    let marker = timeMatch[3];
    if (!marker) {
      const rest = text.slice(timeMatch.index + timeMatch[0].length);
      const later = rest.match(/\d{1,2}:\d{2}\s*(am|pm|a|p)\b/i);
      if (later) marker = later[1];
    }
    marker = marker ? marker[0].toLowerCase() : null;
    if (marker === 'p' && hour !== 12) hour += 12;
    if (marker === 'a' && hour === 12) hour = 0;
  }

  if (!timeZone) return new Date(year, month, day, hour, minute);

  // Treat the parsed fields as wall-clock time in timeZone.
  const guess = Date.UTC(year, month, day, hour, minute);
  let result = guess - timeZoneOffset(new Date(guess), timeZone);
  result = guess - timeZoneOffset(new Date(result), timeZone);
  return new Date(result);
}

module.exports = { parseSessionStart };
