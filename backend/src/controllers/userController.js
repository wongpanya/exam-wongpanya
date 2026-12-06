const path = require('path');
const fs = require('fs');
const asyncHandler = require('express-async-handler');
const User = require('../models/userModel');
const ExamAttempt = require('../models/examAttemptModel');
const jwt = require('jsonwebtoken');
const { historyCache } = require('../utils/cache');
const { isScoreFinal } = require('../services/grading/attemptScoreService');

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const buildStudentListQuery = (search = '') => {
    const query = { role: 'student' };
    const trimmedSearch = String(search || '').trim();

    if (!trimmedSearch) return query;

    const searchRegex = new RegExp(escapeRegex(trimmedSearch), 'i');
    query.$or = [
        { title: searchRegex },
        { firstName: searchRegex },
        { lastName: searchRegex },
        { email: searchRegex },
        { phoneNumber: searchRegex }
    ];

    return query;
};

const getStudentCode = (email = '') => String(email).split('@')[0] || '';

const escapeCsvValue = (value) => {
    let stringValue = String(value ?? '');
    if (/^[=+\-@\t\r]/.test(stringValue)) {
        stringValue = `'${stringValue}`;
    }
    return `"${stringValue.replace(/"/g, '""')}"`;
};

const getEffectiveRole = (user) => (
    String(user.email || '').toLowerCase() === '66025694@up.ac.th'
        ? 'teacher'
        : user.role
);

// Generate JWT Token
const generateToken = (id, role) => {
    return jwt.sign({ id }, process.env.JWT_SECRET, {
        expiresIn: role === 'teacher' ? '1d' : '7d',
    });
};

// @desc    Register a new user
// @route   POST /api/users/register
// @access  Public
const registerUser = asyncHandler(async (req, res) => {
    const { title, firstName, lastName, phoneNumber, email, password } = req.body;

    const userExists = await User.findOne({ email });

    if (userExists) {
        res.status(400);
        throw new Error('User already exists');
    }

    const user = await User.create({
        title,
        firstName,
        lastName,
        phoneNumber,
        email,
        password,
        role: 'student' // Force role to student
    });

    if (user) {
        const role = getEffectiveRole(user);
        res.status(201).json({
            _id: user._id,
            title: user.title,
            firstName: user.firstName,
            lastName: user.lastName,
            phoneNumber: user.phoneNumber,
            email: user.email,
            role,
            seenTutorials: user.seenTutorials || [],
            token: generateToken(user._id, role),
        });
    } else {
        res.status(400);
        throw new Error('Invalid user data');
    }
});

// @desc    Auth user & get token
// @route   POST /api/users/login
// @access  Public
const authUser = asyncHandler(async (req, res) => {
    const { email, password, studentCode } = req.body;

    const user = await User.findOne({ email });

    if (user && (await user.matchPassword(password))) {
        let emailMigrated = false;

        if (user.role === 'student' && !user.email.toLowerCase().endsWith('@up.ac.th')) {
            if (!studentCode) {
                return res.status(409).json({
                    message: 'บัญชีนักเรียนนี้ใช้อีเมลนอกมหาวิทยาลัย กรุณากรอกรหัสนิสิตเพื่อเปลี่ยนเป็น @up.ac.th',
                    requiresStudentCode: true,
                });
            }

            const newEmail = `${studentCode.toLowerCase()}@up.ac.th`;
            const emailExists = await User.findOne({
                email: newEmail,
                _id: { $ne: user._id },
            });

            if (emailExists) {
                return res.status(409).json({
                    message: 'รหัสนิสิตนี้ถูกใช้กับบัญชีอื่นแล้ว กรุณาติดต่ออาจารย์ผู้ดูแล',
                    requiresStudentCode: true,
                });
            }

            user.email = newEmail;
            await user.save();
            emailMigrated = true;
        }

        const role = getEffectiveRole(user);
        res.json({
            _id: user._id,
            title: user.title,
            firstName: user.firstName,
            lastName: user.lastName,
            phoneNumber: user.phoneNumber,
            email: user.email,
            role,
            seenTutorials: user.seenTutorials || [],
            emailMigrated,
            token: generateToken(user._id, role),
        });
    } else {
        res.status(401);
        throw new Error('Invalid email or password');
    }
});

// @desc    Get all students
// @route   GET /api/users/students
// @access  Private/Teacher
const getStudents = asyncHandler(async (req, res) => {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const skip = (page - 1) * limit;
    const query = buildStudentListQuery(req.query.search);

    const [students, total] = await Promise.all([
        User.find(query)
            .select('-password')
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit),
        User.countDocuments(query)
    ]);

    const totalPages = Math.max(Math.ceil(total / limit), 1);

    res.json({
        students,
        pagination: {
            page,
            limit,
            total,
            totalPages,
            hasNextPage: page < totalPages,
            hasPrevPage: page > 1
        }
    });
});

// @desc    Export students as CSV
// @route   GET /api/users/students/export
// @access  Private/Teacher
const exportStudentsCsv = asyncHandler(async (req, res) => {
    const query = buildStudentListQuery(req.query.search);
    const students = await User.find(query)
        .select('title firstName lastName email phoneNumber role createdAt')
        .sort({ createdAt: -1, _id: -1 })
        .lean();

    const headers = ['ลำดับ', 'รหัสนักเรียน', 'คำนำหน้า', 'ชื่อ', 'นามสกุล', 'อีเมล', 'เบอร์โทร', 'สถานะ'];
    const lines = [
        headers.map(escapeCsvValue).join(','),
        ...students.map((student, index) => [
            index + 1,
            getStudentCode(student.email),
            student.title,
            student.firstName,
            student.lastName,
            student.email,
            student.phoneNumber,
            student.role
        ].map(escapeCsvValue).join(','))
    ];

    const csv = `\uFEFF${lines.join('\n')}`;
    const date = new Date().toISOString().slice(0, 10);

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="students-${date}.csv"`);
    res.send(csv);
});

// @desc    Get student's exam history
// @route   GET /api/users/me/history
// @access  Private
const getStudentHistory = asyncHandler(async (req, res) => {
    const cacheKey = `student_history_${req.user._id}`;
    const cached = historyCache.get(cacheKey);
    if (cached) return res.json(cached);

    const attempts = await ExamAttempt.find({ student: req.user._id })
        .select('-answers -answerHistory -choiceOrder -questionOrder -aiScore -teacherScore -objectiveScore')
        .populate('exam', 'title durationMin')
        .populate('session', 'status startedAt endedAt')
        .sort({ createdAt: -1 });
        
    const responsePayload = attempts.map((attempt) => {
        const safeAttempt = attempt.toObject();
        if (!isScoreFinal(attempt.gradingStatus)) {
            safeAttempt.score = null;
            safeAttempt.finalScore = null;
        }
        return safeAttempt;
    });

    historyCache.set(cacheKey, responsePayload, 60);
    res.json(responsePayload);
});

// @desc    Update user profile (teacher can edit any student)
// @route   PUT /api/users/:id
// @access  Private/Teacher
const updateUser = asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id);

    if (!user) {
        res.status(404);
        throw new Error('User not found');
    }

    const { title, firstName, lastName, phoneNumber, email } = req.body;

    if (title) user.title = title;
    if (firstName) user.firstName = firstName;
    if (lastName) user.lastName = lastName;
    if (phoneNumber) user.phoneNumber = phoneNumber;
    if (email) user.email = email;

    const updatedUser = await user.save();

    res.json({
        _id: updatedUser._id,
        title: updatedUser.title,
        firstName: updatedUser.firstName,
        lastName: updatedUser.lastName,
        phoneNumber: updatedUser.phoneNumber,
        email: updatedUser.email,
        role: updatedUser.email === '66025694@up.ac.th' ? 'teacher' : updatedUser.role,
        seenTutorials: updatedUser.seenTutorials || [],
    });
});

// @desc    Reset user password (teacher can reset any student's password)
// @route   PUT /api/users/:id/reset-password
// @access  Private/Teacher
const resetPassword = asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id);

    if (!user) {
        res.status(404);
        throw new Error('User not found');
    }

    const { newPassword } = req.body;

    if (!newPassword || newPassword.length < 6) {
        res.status(400);
        throw new Error('รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร');
    }

    user.password = newPassword;
    await user.save();

    res.json({ message: 'รีเซ็ตรหัสผ่านเรียบร้อยแล้ว' });
});

// @desc    Delete a user (teacher can delete any student)
// @route   DELETE /api/users/:id
// @access  Private/Teacher
const deleteUser = asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id);

    if (!user) {
        res.status(404);
        throw new Error('User not found');
    }

    // Prevent deleting other teachers/admins/devs
    if (user.role !== 'student') {
        res.status(403);
        throw new Error('สามารถลบได้เฉพาะนักเรียนเท่านั้น');
    }

    await user.deleteOne();

    res.json({ message: 'ลบผู้ใช้เรียบร้อยแล้ว' });
});

// @desc    Mark a tutorial as seen
// @route   PUT /api/users/me/seen-tutorial
// @access  Private
const markTutorialAsSeen = asyncHandler(async (req, res) => {
    const { tutorialId } = req.body;

    if (!tutorialId) {
        res.status(400);
        throw new Error('Please provide tutorialId');
    }

    const user = await User.findById(req.user._id);

    if (!user) {
        res.status(404);
        throw new Error('User not found');
    }

    if (!user.seenTutorials) {
        user.seenTutorials = [];
    }

    if (!user.seenTutorials.includes(tutorialId)) {
        user.seenTutorials.push(tutorialId);
        await user.save();
    }

    res.json({
        message: `Tutorial ${tutorialId} marked as seen`,
        seenTutorials: user.seenTutorials
    });
});

const getAnnouncements = asyncHandler(async (req, res) => {
    const filePath = path.join(__dirname, '../data/announcements.json');
    if (!fs.existsSync(filePath)) {
        return res.json([]);
    }
    const data = fs.readFileSync(filePath, 'utf8');
    const announcements = JSON.parse(data);

    // Fetch user to check read status
    const user = await User.findById(req.user._id);
    const readIds = user?.readAnnouncements || [];

    const announcementsWithReadStatus = announcements.map(ann => ({
        ...ann,
        read: readIds.includes(ann.id)
    }));

    res.json(announcementsWithReadStatus);
});

// @desc    Mark an announcement as read
// @route   PUT /api/users/me/read-announcement
// @access  Private
const markAnnouncementAsRead = asyncHandler(async (req, res) => {
    const { announcementId } = req.body;

    if (!announcementId) {
        res.status(400);
        throw new Error('Please provide announcementId');
    }

    const user = await User.findById(req.user._id);

    if (!user) {
        res.status(404);
        throw new Error('User not found');
    }

    if (!user.readAnnouncements) {
        user.readAnnouncements = [];
    }

    if (!user.readAnnouncements.includes(announcementId)) {
        user.readAnnouncements.push(announcementId);
        await user.save();
    }

    res.json({
        message: `Announcement ${announcementId} marked as read`,
        readAnnouncements: user.readAnnouncements
    });
});

module.exports = {
    registerUser,
    authUser,
    getStudents,
    exportStudentsCsv,
    getStudentHistory,
    updateUser,
    resetPassword,
    deleteUser,
    markTutorialAsSeen,
    getAnnouncements,
    markAnnouncementAsRead,
};
