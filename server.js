// Load .env file if it exists (for local development)
// In production, use server environment variables instead
const dotenv = require('dotenv');
const fs = require('fs');
if (fs.existsSync('.env')) {
  dotenv.config();
  console.log('✓ Loaded environment variables from .env file');
} else {
  console.log('✓ Using server environment variables (no .env file found)');
}

const express = require('express');
const bodyParser = require('body-parser');
const path = require('path');
const nodemailer = require('nodemailer');
const jwt = require('jsonwebtoken');
const db = require('./db');
const { parseSessionStart } = require('./session-dates');

const app = express();
const PORT = process.env.PORT || 3000;
const SESSION_CHILD_LIMIT = 450;

// Event year shown in email subjects and text. Update this each year.
const EVENT_YEAR = 2026;
// Identical registrations within this many minutes are treated as resubmits.
const DUPLICATE_WINDOW_MINUTES = 5;
// Friends and Family registration closes this many hours before the session starts.
const FNF_REGISTRATION_CLOSE_HOURS = 48;
const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-in-production';

// Admin credentials (in production, use a proper user database)
const ADMIN_USERS = {
  'admin': 'admin123' // username: password
};

// Email configuration
// Configure via environment variables (either .env file or server environment variables)
// Required variables: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS
const emailConfig = {
  host: process.env.SMTP_HOST,
  port: parseInt(process.env.SMTP_PORT) || 587,
  secure: false, // true for 465, false for other ports
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
};

// Validate email configuration
if (!emailConfig.host || !emailConfig.auth.user || !emailConfig.auth.pass) {
  console.warn('⚠️  Warning: Email configuration incomplete. Set SMTP_HOST, SMTP_USER, and SMTP_PASS environment variables.');
  console.warn('   Email notifications will not work until these are configured.');
} else {
  console.log('✓ Email configuration loaded:', emailConfig.host, 'as', emailConfig.auth.user);
}

const emailTransporter = nodemailer.createTransport(emailConfig);

// Middleware
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(express.static('public'));

// Get total children count for a specific session
async function getSessionChildCount(session) {
  let totalChildren = 0;

  // Count children from general registrations
  const generalResult = await db.exec(`
    SELECT SUM(num_children) as total
    FROM general_registrations
    WHERE session = ?
  `, [session]);

  const generalCount = (generalResult.length > 0 && generalResult[0].values.length > 0)
    ? (generalResult[0].values[0][0] || 0)
    : 0;

  // Count children from member registrations
  const memberResult = await db.exec(`
    SELECT SUM(num_children) as total
    FROM member_registrations
    WHERE session = ?
  `, [session]);

  const memberCount = (memberResult.length > 0 && memberResult[0].values.length > 0)
    ? (memberResult[0].values[0][0] || 0)
    : 0;

  totalChildren = generalCount + memberCount;

  console.log(`🔍 getSessionChildCount("${session}"): general=${generalCount}, member=${memberCount}, total=${totalChildren}`);

  return totalChildren;
}

// Get session info from database
async function getSessionInfo(sessionName) {
  const result = await db.exec(`SELECT * FROM sessions WHERE name = ? AND is_active = 1`, [sessionName]);
  if (result.length > 0 && result[0].values.length > 0) {
    const columns = result[0].columns;
    const values = result[0].values[0];
    const session = {};
    columns.forEach((col, idx) => {
      session[col] = values[idx];
    });
    return session;
  }
  return null;
}

// Check if a session is still available (under the child limit)
async function isSessionAvailable(sessionName) {
  const sessionInfo = await getSessionInfo(sessionName);
  if (!sessionInfo) return false;

  const currentCount = await getSessionChildCount(sessionName);
  return currentCount < sessionInfo.child_limit;
}

// Get session limit
async function getSessionLimit(sessionName) {
  const sessionInfo = await getSessionInfo(sessionName);
  return sessionInfo ? sessionInfo.child_limit : SESSION_CHILD_LIMIT;
}

// Get all sessions with their current child counts
async function getAllSessionsWithCounts(sessionList) {
  return Promise.all(sessionList.map(async sessionName => {
    const sessionInfo = await getSessionInfo(sessionName);
    const childCount = await getSessionChildCount(sessionName);
    const limit = sessionInfo ? sessionInfo.child_limit : SESSION_CHILD_LIMIT;

    return {
      session: sessionName,
      childCount: childCount,
      available: childCount < limit,
      spotsRemaining: limit - childCount,
      limit: limit
    };
  }));
}

// Get sessions from database
async function getSessionsFromDB(type) {
  let query = 'SELECT name FROM sessions WHERE is_active = 1';
  const params = [];

  if (type === 'general') {
    query += ' AND (type = ? OR type = ?)';
    params.push('general', 'both');
  } else if (type === 'member') {
    query += ' AND (type = ? OR type = ?)';
    params.push('member', 'both');
  }

  query += ' ORDER BY display_order';

  const result = await db.exec(query, params);
  if (result.length > 0 && result[0].values.length > 0) {
    return result[0].values.map(row => row[0]);
  }
  return [];
}

// The Friends and Family session is the active session of type 'member'.
// Its registration closes FNF_REGISTRATION_CLOSE_HOURS before it starts.
function isFnfRegistrationClosed(sessionName, now = new Date()) {
  const start = parseSessionStart(sessionName);
  if (!start) return false; // Can't tell from the name: leave it open.
  return start.getTime() - now.getTime() <= FNF_REGISTRATION_CLOSE_HOURS * 60 * 60 * 1000;
}

async function getFnfSessionNames() {
  const result = await db.exec(
    `SELECT name FROM sessions WHERE is_active = 1 AND type = ? ORDER BY display_order`,
    ['member']
  );
  return (result.length > 0) ? result[0].values.map(row => row[0]) : [];
}

// Closed when there is a Friends and Family session and every one is inside
// the closing window.
async function isFnfRegistrationClosedNow() {
  const names = await getFnfSessionNames();
  return names.length > 0 && names.every(name => isFnfRegistrationClosed(name));
}

// Email sending functions
async function sendGeneralRegistrationEmail(registrationData) {
  const childrenList = registrationData.children_details
    ? JSON.parse(registrationData.children_details).map((child, index) =>
        `${index + 1}. ${child.name} (Age: ${child.age})`
      ).join('<br>')
    : 'None';

  const mailOptions = {
    from: process.env.SMTP_USER || 'your-email@example.com',
    to: registrationData.email,
    subject: `Alpine Village ${EVENT_YEAR} Registration Confirmation`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <div style="text-align: center; margin-bottom: 30px;">
          <img src="cid:logo" alt="Alpine Village Logo" style="max-width: 200px; height: auto;">
        </div>

        <p>Hi ${registrationData.first_name},</p>

        <p>You have reserved the following tickets for Alpine Village ${EVENT_YEAR} at Trinity Baptist Church.</p>

        <p><strong>Session:</strong> ${registrationData.session}</p>
        <p><strong>Adult/older children (6th grade +) tickets:</strong> ${registrationData.num_adults}</p>
        <p><strong>Children (up to 5th grade) tickets:</strong> ${registrationData.num_children}</p>

        <p>Please email <a href="mailto:alpinevillage@trinitybaptistchurch.org">alpinevillage@trinitybaptistchurch.org</a>, if these ticket reservations need to be changed or cancelled. Space is limited for all sessions. When we know about changes and cancellations we can offer unused tickets to others.</p>

        <p>At all sessions we are collecting non-perishable food donations for Brinkley Heights Ministries. These donations are not required to attend, but the opportunity is available for all that want to participate. Specific items requested include: canned meat, canned fruit, canned vegetables, canned beans, mac & cheese, cereal, saltines, and peanut butter. Please do not donate expired items.</p>

        <h3 style="color: #c54545;">Here are a few reminders as you prepare to come to Alpine Village this year:</h3>
        <ul>
          <li>Paper tickets are not required. You will check-in at the registration table when you arrive.</li>
          <li>Doors will open promptly at the start time of the session and all activities will be available until the Village closes at the designed end time. However, the North Pole line will close 15 minutes before the session ends.</li>
          <li>For your safety, our security team will be checking all bags when you enter. Please be assured that our team is well trained and will handle this with the upmost professionalism.</li>
          <li>No strollers are allowed in the Village, except for children with special needs.</li>
          <li>No animals are allowed in the Village. Registered service animals are permitted, with prior notification. Documentation must be presented at the church and verified by the Alpine Village director, prior to attending Alpine Village.</li>
          <li>We recommend, if possible, leaving heavy coats in your car. We do not have the space to store winter gear for our guests. If there is more than one adult in your party, you are welcome to drop off party members under the awning at the door.</li>
        </ul>

        <p>If you have any questions, please contact us at <a href="mailto:alpinevillage@trinitybaptistchurch.org">alpinevillage@trinitybaptistchurch.org</a>.</p>

        <p><strong>Christmas Blessings to all!</strong><br>
        The Alpine Village Team</p>

        <div style="margin-top: 30px; padding: 15px; background-color: #f5f5f5; border-left: 4px solid #c54545;">
          <p style="margin: 0; font-style: italic; color: #666;">
            "And the angel said unto them, Fear not: for, behold, I bring you good tidings of great joy, which shall be to all people. For unto you is born this day in the city of David a Saviour, which is Christ the Lord. And this shall be a sign unto you; Ye shall find the babe wrapped in swaddling clothes, lying in a manger." - Luke 2:10-12
          </p>
        </div>
      </div>
    `,
    attachments: [{
      filename: 'AV Logo.png',
      path: __dirname + '/public/images/AV Logo.png',
      cid: 'logo'
    }]
  };

  try {
    await emailTransporter.sendMail(mailOptions);
    console.log('Email sent successfully to:', registrationData.email);
    return true;
  } catch (error) {
    console.error('Error sending email:', error);
    return false;
  }
}

async function sendMemberRegistrationEmail(registrationData) {
  const childrenList = registrationData.children_details
    ? JSON.parse(registrationData.children_details).map((child, index) =>
        `${index + 1}. ${child.name} (Age: ${child.age})`
      ).join('<br>')
    : 'None';

  const mailOptions = {
    from: process.env.SMTP_USER || 'your-email@example.com',
    to: registrationData.email,
    subject: `Alpine Village ${EVENT_YEAR} Registration Confirmation`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <div style="text-align: center; margin-bottom: 30px;">
          <img src="cid:logo" alt="Alpine Village Logo" style="max-width: 200px; height: auto;">
        </div>

        <p>Hi ${registrationData.member_first_name},</p>

        <p>You have reserved the following tickets for Alpine Village ${EVENT_YEAR} at Trinity Baptist Church for the Friends and Family session on ${String(registrationData.session).replace(/\s*\(Friends\s*&\s*Family\)\s*$/i, '')}.</p>

        <p><strong>Guest Name:</strong> ${registrationData.first_name} ${registrationData.last_name}</p>
        <p><strong>Adult/older children (6th grade +) tickets:</strong> ${registrationData.num_adults}</p>
        <p><strong>Children (up to 5th grade) tickets:</strong> ${registrationData.num_children}</p>

        <p>Please email <a href="mailto:alpinevillage@trinitybaptistchurch.org">alpinevillage@trinitybaptistchurch.org</a>, if these ticket reservations need to be changed or cancelled.</p>

        <p>At all sessions we are collecting non-perishable food donations for Brinkley Heights Ministries. These donations are not required to attend, but the opportunity is available for all that want to participate. Specific items requested include: canned meat, canned fruit, canned vegetables, canned beans, mac & cheese, cereal, saltines, and peanut butter. Please do not donate expired items.</p>

        <p><strong>Please let your guests know the following:</strong></p>
        <ul>
          <li>Paper tickets are not required. They will check-in at the registration table when they arrive.</li>
          <li>Doors will open promptly at the start time of the session and all activities will be available until the Village closes at the designed end time. However, the North Pole line will close 15 minutes before the session ends.</li>
          <li>For your safety, our security team will be checking all bags at the entrance. Please be assured that our team is well trained and will handle this with the upmost professionalism.</li>
          <li>No strollers are allowed in the Village, except for children with special needs.</li>
          <li>No animals are allowed in the Village. Registered service animals are permitted, with prior notification. Documentation must be presented at the church and verified by the Alpine Village director, prior to attending Alpine Village.</li>
          <li>We recommend, if possible, leaving heavy coats in the car. We do not have the space to store winter gear for our guests. If there is more than one adult in your party, you are welcome to drop off party members under the awning at the door.</li>
        </ul>

        <p>If you have any questions, please contact us at <a href="mailto:alpinevillage@trinitybaptistchurch.org">alpinevillage@trinitybaptistchurch.org</a>.</p>

        <p><strong>Christmas Blessings to all!</strong><br>
        The Alpine Village Team</p>

        <div style="margin-top: 30px; padding: 15px; background-color: #f5f5f5; border-left: 4px solid #c54545;">
          <p style="margin: 0; font-style: italic; color: #666;">
            "And the angel said unto them, Fear not: for, behold, I bring you good tidings of great joy, which shall be to all people. For unto you is born this day in the city of David a Saviour, which is Christ the Lord. And this shall be a sign unto you; Ye shall find the babe wrapped in swaddling clothes, lying in a manger." - Luke 2:10-12
          </p>
        </div>
      </div>
    `,
    attachments: [{
      filename: 'AV Logo.png',
      path: __dirname + '/public/images/AV Logo.png',
      cid: 'logo'
    }]
  };

  try {
    await emailTransporter.sendMail(mailOptions);
    console.log('Email sent successfully to:', registrationData.email);
    return true;
  } catch (error) {
    console.error('Error sending email:', error);
    return false;
  }
}

// Reminder email function
async function sendReminderEmail(registrationData) {
  const mailOptions = {
    from: process.env.SMTP_USER || 'your-email@example.com',
    to: registrationData.email,
    subject: `Alpine Village ${EVENT_YEAR} - Reminder for Your Upcoming Session`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <div style="text-align: center; margin-bottom: 30px;">
          <img src="cid:logo" alt="Alpine Village Logo" style="max-width: 200px; height: auto;">
        </div>

        <p>Hi ${registrationData.first_name},</p>

        <p>Trinity is looking forward to having your family attend the 27th year of Alpine Village.</p>

        <p>You have tickets reserved for the session on <strong>${registrationData.session}</strong>. You have <strong>${registrationData.num_adults}</strong> adult/older children (6th grade +) tickets and <strong>${registrationData.num_children}</strong> children tickets reserved.</p>

        <p>Please email <a href="mailto:alpinevillage@trinitybaptistchurch.org">alpinevillage@trinitybaptistchurch.org</a>, if these ticket reservations need to be changed or cancelled. Space is limited for all sessions. When we know about changes and cancellations we can offer unused tickets to others.</p>

        <p>At all sessions we are collecting non-perishable food donations for Brinkley Heights Ministries. These donations are not required to attend, but the opportunity is available for all that want to participate. Specific items requested include: canned meat, canned fruit, canned vegetables, canned beans, mac & cheese, cereal, saltines, and peanut butter. Please do not donate expired items.</p>

        <h3 style="color: #c54545;">Here are a few reminders as you prepare to come to Alpine Village this year:</h3>
        <ul>
          <li>Paper tickets are not required. You will check-in at the registration table when you arrive.</li>
          <li>Doors will open promptly at the start time of the session and all activities will be available until the Village closes at the designed end time. However, the North Pole line will close 15 minutes before the session ends.</li>
          <li>For your safety, our security team will be checking all bags when you enter. Please be assured that our team is well trained and will handle this with the upmost professionalism.</li>
          <li>No strollers are allowed in the Village, except for children with special needs.</li>
          <li>No animals are allowed in the Village. Registered service animals are permitted, with prior notification. Documentation must be presented at the church and verified by the Alpine Village director, prior to attending Alpine Village.</li>
          <li>We recommend, if possible, leaving heavy coats in your car. We do not have the space to store winter gear for our guests. If there is more than one adult in your party, you are welcome to drop off party members under the awning at the door.</li>
        </ul>

        <p>If you have any questions, please contact us at <a href="mailto:alpinevillage@trinitybaptistchurch.org">alpinevillage@trinitybaptistchurch.org</a>.</p>

        <p><strong>Christmas Blessings to all!</strong><br>
        The Alpine Village Team</p>

        <div style="margin-top: 30px; padding: 15px; background-color: #f5f5f5; border-left: 4px solid #c54545;">
          <p style="margin: 0; font-style: italic; color: #666;">
            "And the angel said unto them, Fear not: for, behold, I bring you good tidings of great joy, which shall be to all people. For unto you is born this day in the city of David a Saviour, which is Christ the Lord. And this shall be a sign unto you; Ye shall find the babe wrapped in swaddling clothes, lying in a manger." - Luke 2:10-12
          </p>
        </div>
      </div>
    `,
    attachments: [{
      filename: 'AV Logo.png',
      path: __dirname + '/public/images/AV Logo.png',
      cid: 'logo'
    }]
  };

  try {
    await emailTransporter.sendMail(mailOptions);
    console.log('Reminder email sent successfully to:', registrationData.email);
    return true;
  } catch (error) {
    console.error('Error sending reminder email:', error);
    return false;
  }
}

// Authentication middleware
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ success: false, message: 'Access denied. No token provided.' });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({ success: false, message: 'Invalid or expired token.' });
    }
    req.user = user;
    next();
  });
}

// Routes
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/home', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'home.html'));
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/sessions', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'sessions.html'));
});

app.get('/general', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'general.html'));
});

app.get('/member', async (req, res) => {
  try {
    if (await isFnfRegistrationClosedNow()) {
      return res.redirect('/registration-closed');
    }
  } catch (err) {
    console.error('Error checking Friends and Family registration window:', err);
  }
  res.sendFile(path.join(__dirname, 'public', 'member.html'));
});

app.get('/registration-closed', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'registration-closed.html'));
});

// Login endpoint
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ success: false, message: 'Username and password required' });
  }

  // Check credentials
  if (ADMIN_USERS[username] && ADMIN_USERS[username] === password) {
    // Generate JWT token
    const token = jwt.sign({ username }, JWT_SECRET, { expiresIn: '24h' });
    res.json({ success: true, token, message: 'Login successful' });
  } else {
    res.status(401).json({ success: false, message: 'Invalid username or password' });
  }
});

// API endpoint to get reservations by session (protected)
app.get('/api/reservations', authenticateToken, async (req, res) => {
  const { session } = req.query;

  if (!session) {
    return res.status(400).json({ success: false, message: 'Session parameter required' });
  }

  try {
    let reservations = [];

    // Get general registrations
    const generalResult = await db.exec(`
      SELECT * FROM general_registrations
      WHERE session = ?
      ORDER BY created_at DESC
    `, [session]);

    if (generalResult.length > 0 && generalResult[0].values.length > 0) {
      const columns = generalResult[0].columns;
      generalResult[0].values.forEach(row => {
        const reservation = {};
        columns.forEach((col, idx) => {
          reservation[col] = row[idx];
        });
        reservation.type = 'general';
        reservations.push(reservation);
      });
    }

    // Get member registrations
    const memberResult = await db.exec(`
      SELECT * FROM member_registrations
      WHERE session = ?
      ORDER BY created_at DESC
    `, [session]);

    if (memberResult.length > 0 && memberResult[0].values.length > 0) {
      const columns = memberResult[0].columns;
      memberResult[0].values.forEach(row => {
        const reservation = {};
        columns.forEach((col, idx) => {
          reservation[col] = row[idx];
        });
        reservation.type = 'member';
        reservations.push(reservation);
      });
    }

    // Calculate stats
    const totalRegistrations = reservations.length;
    const totalAdults = reservations.reduce((sum, r) => sum + (r.num_adults || 0), 0);
    const totalChildren = reservations.reduce((sum, r) => sum + (r.num_children || 0), 0);
    const sessionLimit = await getSessionLimit(session);
    const spotsRemaining = sessionLimit - totalChildren;

    res.json({
      success: true,
      reservations,
      stats: {
        totalRegistrations,
        totalAdults,
        totalChildren,
        spotsRemaining,
        limit: sessionLimit
      }
    });
  } catch (err) {
    console.error('Error fetching reservations:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch reservations' });
  }
});

// API endpoint to get available general sessions
app.get('/api/sessions/general', async (req, res) => {
  try {
    const sessionNames = await getSessionsFromDB('general');
    const sessionsWithCounts = await getAllSessionsWithCounts(sessionNames);
    const availableSessions = sessionsWithCounts.filter(s => s.available);
    res.json({
      success: true,
      sessions: availableSessions
    });
  } catch (err) {
    console.error('Error fetching general sessions:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch sessions' });
  }
});

// API endpoint to get available member sessions
app.get('/api/sessions/member', async (req, res) => {
  try {
    const sessionNames = await getSessionsFromDB('member');
    const sessionsWithCounts = await getAllSessionsWithCounts(sessionNames);
    const availableSessions = sessionsWithCounts.filter(s => s.available);
    res.json({
      success: true,
      sessions: availableSessions
    });
  } catch (err) {
    console.error('Error fetching member sessions:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch sessions' });
  }
});

// API endpoint to get all sessions for admin (including full ones)
app.get('/api/sessions/all', authenticateToken, async (req, res) => {
  try {
    const sessionNames = await getSessionsFromDB('all');
    const sessionsWithCounts = await getAllSessionsWithCounts(sessionNames);
    res.json({
      success: true,
      sessions: sessionsWithCounts
    });
  } catch (err) {
    console.error('Error fetching all sessions:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch sessions' });
  }
});

// API endpoint to get all sessions including inactive ones for admin
app.get('/api/sessions/all-with-inactive', authenticateToken, async (req, res) => {
  try {
    const query = 'SELECT name, is_active, type, child_limit FROM sessions ORDER BY display_order';
    const result = await db.exec(query);

    if (result.length > 0 && result[0].values.length > 0) {
      const sessions = await Promise.all(result[0].values.map(async row => {
        const sessionName = row[0];
        const isActive = row[1];
        const childCount = await getSessionChildCount(sessionName);
        const limit = row[3] || SESSION_CHILD_LIMIT;

        return {
          name: sessionName,
          is_active: isActive === 1,
          type: row[2],
          childCount: childCount,
          available: childCount < limit,
          spotsRemaining: limit - childCount,
          limit: limit
        };
      }));

      res.json({
        success: true,
        sessions: sessions
      });
    } else {
      res.json({
        success: true,
        sessions: []
      });
    }
  } catch (err) {
    console.error('Error fetching all sessions with inactive:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch sessions' });
  }
});

// Handle general registration form submission
app.post('/api/register/general', async (req, res) => {
  const {
    first_name, last_name, email, phone, street_address, city, state, zip,
    num_adults, num_children, children_details, comments, request_church_info, session
  } = req.body;

  try {
    // Validate session exists and is active
    const sessionInfo = await getSessionInfo(session);
    if (!sessionInfo) {
      return res.status(400).json({
        success: false,
        message: 'Invalid session selected'
      });
    }

    // Check if this session is available for general registration
    const generalSessions = await getSessionsFromDB('general');
    if (!generalSessions.includes(session)) {
      return res.status(400).json({
        success: false,
        message: 'This session is not available for general registration'
      });
    }

    // Check if session would exceed child limit
    const currentChildCount = await getSessionChildCount(session);
    const newChildCount = parseInt(num_children) || 0;
    const sessionLimit = sessionInfo.child_limit;

    if (currentChildCount + newChildCount > sessionLimit) {
      const spotsRemaining = sessionLimit - currentChildCount;
      return res.status(400).json({
        success: false,
        message: `This session has reached its capacity. Only ${spotsRemaining} child spots remaining, but you are trying to register ${newChildCount} children.`
      });
    }

    // Treat an identical submission received in the last few minutes as a
    // resubmit (double-click, retry after a slow response) rather than a new
    // registration.
    const recentDuplicate = await db.exec(`SELECT id FROM general_registrations
      WHERE LOWER(email) = LOWER(?) AND LOWER(first_name) = LOWER(?) AND LOWER(last_name) = LOWER(?)
        AND session = ? AND num_adults = ? AND num_children = ?
        AND created_at > NOW() - INTERVAL '${DUPLICATE_WINDOW_MINUTES} minutes'
      LIMIT 1`,
      [email, first_name, last_name, session, parseInt(num_adults) || 0, newChildCount]);
    if (recentDuplicate.length > 0) {
      console.log(`Ignoring duplicate general registration for ${email} (${session})`);
      return res.json({ success: true, message: 'Registration successful!' });
    }

    await db.run(`INSERT INTO general_registrations
      (first_name, last_name, email, phone, street_address, city, state, zip,
       num_adults, num_children, children_details, comments, request_church_info, session)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [first_name, last_name, email, phone, street_address, city, state, zip,
       num_adults, num_children, children_details || '', comments || '',
       request_church_info ? 1 : 0, session]
    );

    // Send confirmation email in the background so a slow SMTP server
    // doesn't delay the response (and tempt the user to submit again).
    // Email failures are logged and never fail the registration.
    sendGeneralRegistrationEmail({
      first_name,
      last_name,
      email,
      phone,
      street_address,
      city,
      state,
      zip,
      num_adults,
      num_children,
      children_details,
      comments,
      session
    }).catch((err) => console.error('Error sending confirmation email:', err));

    res.json({ success: true, message: 'Registration successful!' });
  } catch (err) {
    console.error('Error inserting general registration:', err);
    res.status(500).json({ success: false, message: 'Registration failed' });
  }
});

// Handle member registration form submission
app.post('/api/register/member', async (req, res) => {
  const {
    member_first_name, member_last_name, first_name, last_name, email, phone,
    street_address, city, state, zip, num_adults, num_children, children_details,
    comments, request_church_info, session
  } = req.body;

  try {
    // Validate session exists and is active
    const sessionInfo = await getSessionInfo(session);
    if (!sessionInfo) {
      return res.status(400).json({
        success: false,
        message: 'Invalid session selected'
      });
    }

    // Check if this session is available for member registration
    const memberSessions = await getSessionsFromDB('member');
    if (!memberSessions.includes(session)) {
      return res.status(400).json({
        success: false,
        message: 'This session is not available for member registration'
      });
    }

    if (sessionInfo.type === 'member' && isFnfRegistrationClosed(session)) {
      return res.status(400).json({
        success: false,
        registration_closed: true,
        message: 'Registration for the Friends and Family session is closed. For additional information, please call the church office.'
      });
    }

    // Check if session would exceed child limit
    const currentChildCount = await getSessionChildCount(session);
    const newChildCount = parseInt(num_children) || 0;
    const sessionLimit = sessionInfo.child_limit;

    if (currentChildCount + newChildCount > sessionLimit) {
      const spotsRemaining = sessionLimit - currentChildCount;
      return res.status(400).json({
        success: false,
        message: `This session has reached its capacity. Only ${spotsRemaining} child spots remaining, but you are trying to register ${newChildCount} children.`
      });
    }

    // Same resubmit guard as general registrations. Email is optional for
    // members, so match on the member + guest names instead.
    const recentDuplicate = await db.exec(`SELECT id FROM member_registrations
      WHERE LOWER(member_first_name) = LOWER(?) AND LOWER(member_last_name) = LOWER(?)
        AND LOWER(first_name) = LOWER(?) AND LOWER(last_name) = LOWER(?)
        AND session = ? AND num_adults = ? AND num_children = ?
        AND created_at > NOW() - INTERVAL '${DUPLICATE_WINDOW_MINUTES} minutes'
      LIMIT 1`,
      [member_first_name, member_last_name, first_name, last_name, session,
       parseInt(num_adults) || 0, newChildCount]);
    if (recentDuplicate.length > 0) {
      console.log(`Ignoring duplicate member registration for ${first_name} ${last_name} (${session})`);
      return res.json({ success: true, message: 'Registration successful!' });
    }

    await db.run(`INSERT INTO member_registrations
      (member_first_name, member_last_name, first_name, last_name, email, phone,
       street_address, city, state, zip, num_adults, num_children, children_details,
       comments, request_church_info, session)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [member_first_name, member_last_name, first_name, last_name, email || '',
       phone || '', street_address || '', city || '', state || '', zip || '',
       num_adults, num_children, children_details || '', comments || '',
       request_church_info ? 1 : 0, session]
    );

    // Send confirmation email in the background so a slow SMTP server
    // doesn't delay the response (and tempt the user to submit again).
    // Email failures are logged and never fail the registration.
    sendMemberRegistrationEmail({
      member_first_name,
      member_last_name,
      first_name,
      last_name,
      email,
      phone,
      street_address,
      city,
      state,
      zip,
      num_adults,
      num_children,
      children_details,
      comments,
      session
    }).catch((err) => console.error('Error sending confirmation email:', err));

    res.json({ success: true, message: 'Registration successful!' });
  } catch (err) {
    console.error('Error inserting member registration:', err);
    res.status(500).json({ success: false, message: 'Registration failed' });
  }
});

// Session management API endpoints (protected)

// Get all sessions (including inactive)
app.get('/api/admin/sessions', authenticateToken, async (req, res) => {
  try {
    const result = await db.exec('SELECT * FROM sessions ORDER BY display_order, created_at');

    console.log('📊 Sessions query result:', {
      hasResults: result.length > 0,
      rowCount: result[0]?.values?.length || 0
    });

    if (result.length === 0 || result[0].values.length === 0) {
      console.log('⚠️ No sessions found in database');
      return res.json({ success: true, sessions: [] });
    }

    const columns = result[0].columns;
    const sessions = await Promise.all(result[0].values.map(async row => {
      const session = {};
      columns.forEach((col, idx) => {
        session[col] = row[idx];
      });
      // Add current child count
      session.currentChildCount = await getSessionChildCount(session.name);
      session.spotsRemaining = session.child_limit - session.currentChildCount;

      console.log(`📋 Session "${session.name}": ${session.currentChildCount} children, ${session.spotsRemaining} spots remaining`);

      return session;
    }));

    console.log(`✅ Returning ${sessions.length} sessions to client`);

    // Prevent browser caching of session data
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.json({ success: true, sessions });
  } catch (err) {
    console.error('❌ Error fetching sessions:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch sessions' });
  }
});

// Create new session
app.post('/api/admin/sessions', authenticateToken, async (req, res) => {
  const { name, type, child_limit, display_order } = req.body;

  if (!name || !type || !child_limit) {
    return res.status(400).json({
      success: false,
      message: 'Name, type, and child_limit are required'
    });
  }

  if (!['member', 'both'].includes(type)) {
    return res.status(400).json({
      success: false,
      message: 'Type must be member (Friends and Family) or both (General Session)'
    });
  }

  try {
    await db.run(`INSERT INTO sessions (name, type, child_limit, display_order) VALUES (?, ?, ?, ?)`,
      [name, type, parseInt(child_limit), parseInt(display_order) || 0]);

    res.json({ success: true, message: 'Session created successfully' });
  } catch (err) {
    console.error('Error creating session:', err);
    if (err.code === '23505') {
      res.status(400).json({ success: false, message: 'A session with this name already exists' });
    } else {
      res.status(500).json({ success: false, message: 'Failed to create session' });
    }
  }
});

// Update session
app.put('/api/admin/sessions/:id', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const { name, type, child_limit, is_active, display_order } = req.body;

  if (!name || !type || child_limit === undefined) {
    return res.status(400).json({
      success: false,
      message: 'Name, type, and child_limit are required'
    });
  }

  if (!['member', 'both'].includes(type)) {
    return res.status(400).json({
      success: false,
      message: 'Type must be member (Friends and Family) or both (General Session)'
    });
  }

  try {
    await db.run(`UPDATE sessions SET name = ?, type = ?, child_limit = ?, is_active = ?, display_order = ? WHERE id = ?`,
      [name, type, parseInt(child_limit), is_active ? 1 : 0, parseInt(display_order) || 0, parseInt(id)]);

    res.json({ success: true, message: 'Session updated successfully' });
  } catch (err) {
    console.error('Error updating session:', err);
    if (err.code === '23505') {
      res.status(400).json({ success: false, message: 'A session with this name already exists' });
    } else {
      res.status(500).json({ success: false, message: 'Failed to update session' });
    }
  }
});

// Delete session (soft delete - mark as inactive)
app.delete('/api/admin/sessions/:id', authenticateToken, async (req, res) => {
  const { id } = req.params;

  try {
    // Check if there are registrations for this session
    const sessionResult = await db.exec('SELECT name FROM sessions WHERE id = ?', [parseInt(id)]);

    if (sessionResult.length === 0 || sessionResult[0].values.length === 0) {
      return res.status(404).json({ success: false, message: 'Session not found' });
    }

    const sessionName = sessionResult[0].values[0][0];
    const registrationCount = await getSessionChildCount(sessionName);

    if (registrationCount > 0) {
      // Has registrations, just deactivate
      await db.run('UPDATE sessions SET is_active = 0 WHERE id = ?', [parseInt(id)]);
      return res.json({
        success: true,
        message: 'Session deactivated (has existing registrations)',
        deactivated: true
      });
    } else {
      // No registrations, safe to delete
      await db.run('DELETE FROM sessions WHERE id = ?', [parseInt(id)]);
      return res.json({
        success: true,
        message: 'Session deleted successfully',
        deleted: true
      });
    }
  } catch (err) {
    console.error('Error deleting session:', err);
    res.status(500).json({ success: false, message: 'Failed to delete session' });
  }
});

// Update registration (admin only)
app.put('/api/admin/registrations/:type/:id', authenticateToken, async (req, res) => {
  const { type, id } = req.params;
  const {
    first_name, last_name, email, phone, street_address, city, state, zip,
    num_adults, num_children, children_details, comments, request_church_info,
    session, member_first_name, member_last_name
  } = req.body;

  // Validate type
  if (!['general', 'member'].includes(type)) {
    return res.status(400).json({ success: false, message: 'Invalid registration type' });
  }

  try {
    const tableName = type === 'general' ? 'general_registrations' : 'member_registrations';

    // Check if registration exists
    const checkResult = await db.exec(`SELECT * FROM ${tableName} WHERE id = ?`, [parseInt(id)]);
    if (checkResult.length === 0 || checkResult[0].values.length === 0) {
      return res.status(404).json({ success: false, message: 'Registration not found' });
    }

    // Build update query based on type
    if (type === 'general') {
      await db.run(`UPDATE general_registrations SET
        first_name = ?, last_name = ?, email = ?, phone = ?,
        street_address = ?, city = ?, state = ?, zip = ?,
        num_adults = ?, num_children = ?, children_details = ?,
        comments = ?, request_church_info = ?, session = ?
        WHERE id = ?`,
        [first_name, last_name, email, phone, street_address, city, state, zip,
         num_adults, num_children, children_details || '', comments || '',
         request_church_info ? 1 : 0, session, parseInt(id)]
      );
    } else {
      await db.run(`UPDATE member_registrations SET
        member_first_name = ?, member_last_name = ?,
        first_name = ?, last_name = ?, email = ?, phone = ?,
        street_address = ?, city = ?, state = ?, zip = ?,
        num_adults = ?, num_children = ?, children_details = ?,
        comments = ?, request_church_info = ?, session = ?
        WHERE id = ?`,
        [member_first_name, member_last_name, first_name, last_name, email, phone,
         street_address, city, state, zip, num_adults, num_children,
         children_details || '', comments || '', request_church_info ? 1 : 0,
         session, parseInt(id)]
      );
    }

    res.json({ success: true, message: 'Registration updated successfully' });
  } catch (err) {
    console.error('Error updating registration:', err);
    res.status(500).json({ success: false, message: 'Failed to update registration' });
  }
});

// Bulk delete all registrations (admin only)
app.delete('/api/admin/registrations/bulk/all', authenticateToken, async (req, res) => {
  try {
    // Get counts before deletion
    const generalCount = await db.exec('SELECT COUNT(*) as count FROM general_registrations');
    const memberCount = await db.exec('SELECT COUNT(*) as count FROM member_registrations');

    const generalDeleted = generalCount[0]?.values[0]?.[0] || 0;
    const memberDeleted = memberCount[0]?.values[0]?.[0] || 0;
    const totalDeleted = generalDeleted + memberDeleted;

    // Delete all registrations from both tables
    await db.run('DELETE FROM general_registrations');
    await db.run('DELETE FROM member_registrations');

    res.json({
      success: true,
      message: `Successfully deleted ${totalDeleted} registrations (${generalDeleted} general, ${memberDeleted} member)`,
      deleted: totalDeleted
    });
  } catch (err) {
    console.error('Error bulk deleting all registrations:', err);
    res.status(500).json({ success: false, message: 'Failed to delete registrations' });
  }
});

// Bulk delete registrations by type (admin only)
app.delete('/api/admin/registrations/bulk/:type', authenticateToken, async (req, res) => {
  const { type } = req.params;

  // Validate type
  if (!['general', 'member'].includes(type)) {
    return res.status(400).json({ success: false, message: 'Invalid registration type. Use "general" or "member"' });
  }

  try {
    const tableName = type === 'general' ? 'general_registrations' : 'member_registrations';

    // Get count before deletion
    const countResult = await db.exec(`SELECT COUNT(*) as count FROM ${tableName}`);
    const deletedCount = countResult[0]?.values[0]?.[0] || 0;

    // Delete all registrations of this type
    await db.run(`DELETE FROM ${tableName}`);

    res.json({
      success: true,
      message: `Successfully deleted ${deletedCount} ${type} registrations`,
      deleted: deletedCount
    });
  } catch (err) {
    console.error(`Error bulk deleting ${type} registrations:`, err);
    res.status(500).json({ success: false, message: 'Failed to delete registrations' });
  }
});

// Bulk delete registrations by session (admin only)
app.delete('/api/admin/registrations/bulk/session/:sessionName', authenticateToken, async (req, res) => {
  const { sessionName } = req.params;

  try {
    // Get counts before deletion
    const generalResult = await db.exec('SELECT COUNT(*) as count FROM general_registrations WHERE session = ?', [sessionName]);
    const memberResult = await db.exec('SELECT COUNT(*) as count FROM member_registrations WHERE session = ?', [sessionName]);

    const generalDeleted = generalResult[0]?.values[0]?.[0] || 0;
    const memberDeleted = memberResult[0]?.values[0]?.[0] || 0;
    const totalDeleted = generalDeleted + memberDeleted;

    // Delete registrations for this session
    await db.run('DELETE FROM general_registrations WHERE session = ?', [sessionName]);
    await db.run('DELETE FROM member_registrations WHERE session = ?', [sessionName]);

    res.json({
      success: true,
      message: `Successfully deleted ${totalDeleted} registrations for session "${sessionName}" (${generalDeleted} general, ${memberDeleted} member)`,
      deleted: totalDeleted
    });
  } catch (err) {
    console.error('Error bulk deleting registrations by session:', err);
    res.status(500).json({ success: false, message: 'Failed to delete registrations' });
  }
});

// Delete registration (admin only)
app.delete('/api/admin/registrations/:type/:id', authenticateToken, async (req, res) => {
  const { type, id } = req.params;

  // Validate type
  if (!['general', 'member'].includes(type)) {
    return res.status(400).json({ success: false, message: 'Invalid registration type' });
  }

  try {
    const tableName = type === 'general' ? 'general_registrations' : 'member_registrations';

    // Check if registration exists
    const checkResult = await db.exec(`SELECT * FROM ${tableName} WHERE id = ?`, [parseInt(id)]);
    if (checkResult.length === 0 || checkResult[0].values.length === 0) {
      return res.status(404).json({ success: false, message: 'Registration not found' });
    }

    // Delete the registration
    await db.run(`DELETE FROM ${tableName} WHERE id = ?`, [parseInt(id)]);

    res.json({ success: true, message: 'Registration deleted successfully' });
  } catch (err) {
    console.error('Error deleting registration:', err);
    res.status(500).json({ success: false, message: 'Failed to delete registration' });
  }
});

// Debug endpoint to check session name mismatches
app.get('/api/admin/debug/session-names', authenticateToken, async (req, res) => {
  try {
    // Get all session names from sessions table
    const sessionsResult = await db.exec('SELECT name FROM sessions ORDER BY name');
    const sessionNames = sessionsResult[0]?.values.map(row => row[0]) || [];

    // Get unique session names from general registrations
    const generalResult = await db.exec('SELECT DISTINCT session FROM general_registrations ORDER BY session');
    const generalSessions = generalResult[0]?.values.map(row => row[0]) || [];

    // Get unique session names from member registrations
    const memberResult = await db.exec('SELECT DISTINCT session FROM member_registrations ORDER BY session');
    const memberSessions = memberResult[0]?.values.map(row => row[0]) || [];

    // Get counts for each
    const generalCountResult = await db.exec('SELECT COUNT(*) as count FROM general_registrations');
    const memberCountResult = await db.exec('SELECT COUNT(*) as count FROM member_registrations');

    const generalTotal = generalCountResult[0]?.values[0]?.[0] || 0;
    const memberTotal = memberCountResult[0]?.values[0]?.[0] || 0;

    res.json({
      success: true,
      debug: {
        sessionNames: sessionNames,
        generalRegistrationSessions: generalSessions,
        memberRegistrationSessions: memberSessions,
        totalGeneralRegistrations: generalTotal,
        totalMemberRegistrations: memberTotal,
        sessionCount: sessionNames.length,
        generalSessionCount: generalSessions.length,
        memberSessionCount: memberSessions.length
      }
    });
  } catch (err) {
    console.error('Error in debug endpoint:', err);
    res.status(500).json({ success: false, message: 'Debug query failed' });
  }
});

// Start server
db.ensureSchema()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });
