// controllers/driver/driverLab/LabDriverOrders.js
const LabBooking = require('../../../models/LabBooking');
const Driver = require('../../../models/Driver');
const LabTest = require('../../../models/LabTest'); 
const LabPackage = require('../../../models/LabPackage'); 
const User = require('../../../models/User');
const bcrypt = require('bcryptjs');
const moment = require('moment');
const NoShowConfig = require('../../../models/NoShowConfig');
const mongoose = require('mongoose');
const ProfileUpdateRequest = require('../../../models/ProfileUpdateRequest'); // For handling profile update requests
const { deleteFile } = require('../../../utils/fileHandler');

// Razorpay Utilities integration
const { createRazorpayOrder, verifyRazorpaySignature, fetchAndMapRazorpayPayment } = require('../../../utils/razorpay');

// ==========================================
// 💡 RECALCULATE PRICING ENGINE (Updated to use discountPrice & offerPrice)
// ==========================================
const recalculateBookingPrice = async (bookingId) => {
    const booking = await LabBooking.findById(bookingId)
        .populate('items.tests.testId')
        .populate('items.packages.packageId');
        
    if (!booking) return null;

    let singlePatientCost = 0;
    
    // 🔴 CHANGED: Sync item name/price and safely fallback to existing item.price (e.g. prescription items)
    if (Array.isArray(booking.items?.tests)) {
        booking.items.tests.forEach(t => {
            const unitPrice = t.testId
                ? Number(t.testId.discountPrice ?? t.testId.amount ?? t.price ?? 0)
                : Number(t.price || 0);
            if (t.testId && !t.name) t.name = t.testId.testName;
            t.price = unitPrice;
            singlePatientCost += unitPrice;
        });
    }

    // 🔴 CHANGED: Sync package name/price and safely fallback to existing item.price
    if (Array.isArray(booking.items?.packages)) {
        booking.items.packages.forEach(p => {
            const unitPrice = p.packageId
                ? Number(p.packageId.offerPrice ?? p.packageId.mrp ?? p.price ?? 0)
                : Number(p.price || 0);
            if (p.packageId && !p.name) p.name = p.packageId.packageName;
            p.price = unitPrice;
            singlePatientCost += unitPrice;
        });
    }

    const patientCount = booking.patients?.length || 1;
    const itemTotal = Math.round(singlePatientCost * patientCount);

    // ✅ ADDED: Preserve existing delivery, rapid, distance & coupon values instead of wiping them out
    if (!booking.billSummary) {
        booking.billSummary = {};
    }
    const homeVisitCharge = Number(booking.billSummary.homeVisitCharge || 0);
    const distanceCharge = Number(booking.billSummary.distanceCharge || 0);
    const rapidDeliveryCharge = Number(booking.billSummary.rapidDeliveryCharge || 0);
    const couponDiscount = Number(booking.billSummary.couponDiscount || 0);

    const grandTotal = Math.max(
        0,
        Math.round((itemTotal - couponDiscount) + homeVisitCharge + distanceCharge + rapidDeliveryCharge)
    );

    booking.totalPrice = grandTotal;
    booking.billSummary.itemTotal = itemTotal;
    booking.billSummary.totalAmount = grandTotal;

    await booking.save();
    return booking;
};

// ==========================================
// 1. AUTHENTICATION & PASSWORD OPERATIONS
// ==========================================

// Forgot Password - Send OTP (Figma Screen 10)
const forgotPassword = async (req, res) => {
    try {
        // 🔴 CHANGED: Support email/username/phone/identifier cleanly
        const identifier = String(req.body.email || req.body.username || req.body.phone || req.body.identifier || '').trim();
        if (!identifier) {
            return res.status(400).json({ success: false, message: "Username or phone is required" });
        }

        const driver = await Driver.findOne({
            $or: [{ username: identifier }, { phone: identifier }],
            vendorType: 'Lab'
        });
        if (!driver) return res.status(404).json({ success: false, message: "Phlebotomist account not found" });

        driver.token = "1111"; // Static OTP
        await driver.save();

        res.json({ success: true, message: "OTP sent to registered email", debugOtp: "1111" });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// Verify Forgot Password OTP (Figma Screen 10)
const verifyForgotOtp = async (req, res) => {
    try {
        const { otp } = req.body;
        // 🔴 CHANGED: Added vendorType: 'Lab' and identifier support
        const identifier = String(req.body.email || req.body.username || req.body.phone || req.body.identifier || '').trim();
        if (!identifier || !otp) {
            return res.status(400).json({ success: false, message: "Identifier and OTP are required" });
        }

        const driver = await Driver.findOne({
            $or: [{ username: identifier }, { phone: identifier }],
            vendorType: 'Lab',
            token: String(otp).trim()
        });
        if (!driver) return res.status(400).json({ success: false, message: "Invalid OTP" });

        // ✅ ADDED: Mark OTP as verified so resetPassword cannot be bypassed
        driver.token = "OTP_VERIFIED";
        await driver.save();

        res.json({ success: true, message: "OTP verified successfully. Proceed to reset." });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// Reset Password (Figma Screen 10)

const resetPassword = async (req, res) => {
    try {
        const { password } = req.body;
        // 🔴 CHANGED: Added vendorType: 'Lab', password validation, and OTP_VERIFIED guard
        const identifier = String(req.body.email || req.body.username || req.body.phone || req.body.identifier || '').trim();
        if (!identifier || !password) {
            return res.status(400).json({ success: false, message: "Identifier and new password are required" });
        }

        const driver = await Driver.findOne({
            $or: [{ username: identifier }, { phone: identifier }],
            vendorType: 'Lab'
        });
        if (!driver) return res.status(404).json({ success: false, message: "Phlebotomist account not found" });

        // ✅ ADDED: Prevent direct password reset without OTP verification
        if (driver.token !== "OTP_VERIFIED") {
            return res.status(400).json({ success: false, message: "Please verify OTP before resetting password." });
        }

        driver.password = await bcrypt.hash(String(password), 10);
        driver.token = null;
        await driver.save();

        res.json({ success: true, message: "Password updated successfully!" });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};
// Change Profile Password (Figma Screen 18)
const changePassword = async (req, res) => {
    try {
        const { oldPassword, newPassword } = req.body;

        // ✅ ADDED: Validation for missing inputs & null driver
        if (!oldPassword || !newPassword) {
            return res.status(400).json({ success: false, message: "Old password and new password are required" });
        }

        const driver = await Driver.findById(req.user.id).select('+password');
        if (!driver) {
            return res.status(404).json({ success: false, message: "Phlebotomist account not found" });
        }

        if (!(await bcrypt.compare(String(oldPassword), driver.password))) {
            return res.status(400).json({ success: false, message: "Old password does not match" });
        }

        driver.password = await bcrypt.hash(String(newPassword), 10);
        await driver.save();

        res.json({ success: true, message: "Password changed successfully" });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};


const updateProfile = async (req, res) => {
    try {
        const driverId = req.user.id;
        const { name, address, alternateNumber } = req.body;
       
        const updates = { name, address, alternateNumber };
 
        if (req.files && req.files.profilePic) {
            updates.profilePic = req.files.profilePic[0].path;
        } else if (req.file) {
            updates.profilePic = req.file.path;
        }

        // 🚨 DISK CLEANUP: Delete unapproved files from any existing PENDING request
        const existingPending = await ProfileUpdateRequest.findOne({ vendorId: driverId, vendorModel: 'Driver', status: 'Pending' });
        if (existingPending) {
            if (updates.profilePic && existingPending.updatedFields?.profilePic) {
                deleteFile(existingPending.updatedFields.profilePic);
            }
            await ProfileUpdateRequest.findByIdAndDelete(existingPending._id);
        }
 
        const request = await ProfileUpdateRequest.create({
            vendorId: driverId,
            vendorModel: 'Driver',
            updatedFields: updates,
            status: 'Pending'
        });
 
        res.json({ 
            success: true, 
            message: "Profile changes submitted to Admin for review. Your profile will update once approved.", 
            data: request 
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
 
const getLatestDriverProfileRequest = async (req, res) => {
    try {
        const latestRequest = await ProfileUpdateRequest.findOne({
            vendorId: req.user.id,
            vendorModel: 'Driver'
        })
        .sort({ createdAt: -1 })
        .lean();

        res.json({ success: true, data: latestRequest || null });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// Switch Duty Availability Status (Figma Screen 4, 5)
const toggleDriverStatus = async (req, res) => {
    try {
        const { status } = req.body;

        // ✅ ADDED: Enum validation matching Driver schema
        if (!status || !['Available', 'Busy', 'Offline'].includes(status)) {
            return res.status(400).json({
                success: false,
                message: "Valid status ('Available', 'Busy', 'Offline') is required."
            });
        }

        // 🔴 CHANGED: Sync isOnline boolean with status and exclude password
        const driver = await Driver.findByIdAndUpdate(
            req.user.id,
            { $set: { status, isOnline: status !== 'Offline' } },
            { new: true }
        ).select('-password');

        if (!driver) {
            return res.status(404).json({ success: false, message: "Phlebotomist account not found" });
        }

        res.json({ success: true, message: `Status updated to ${status}`, data: driver });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};


// ==========================================
// 2. WORKFLOW & DIAGNOSTIC MANAGEMENT
// ==========================================

// Get Lab Phlebotomist Dashboard Overview (Figma Screen 2, 3 Map Card)
const getLabDashboard = async (req, res) => {
    try {
        const driverId = req.user.id;

        const driver = await Driver.findById(driverId);
        if (!driver) return res.status(404).json({ success: false, message: "Phlebotomist account not found" });

        // 🔴 CHANGED: Include all active phlebotomist states
        const activeCount = await LabBooking.countDocuments({
            phlebotomistId: driverId,
            status: { $in: ['Phlebotomist Assigned', 'Arrived', 'Sample Collected', 'Sample on the way to lab'] }
        });

        res.json({
            success: true,
            data: {
                driver: {
                    name: driver.name,
                    address: driver.address || "Tdi City Mohali, Punjab",
                    profilePic: driver.profilePic,
                    isOnline: driver.status !== 'Offline',
                    status: driver.status
                },
                activeServicesCount: activeCount
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Get All Lab Assigned Orders (Upgraded with dynamic status-filtering tabs)
// endpoint: GET /driver/lab/orders/list?tab=Active
const getDriverOrders = async (req, res) => {
    try {
        const phlebotomistId = req.user.id;
        const { tab } = req.query; // Expects: 'Active' | 'Complete' | 'Cancelled' | undefined (All)
        
        let query = { phlebotomistId };

        // 🔴 CHANGED: Added missing statuses across tabs so orders never vanish
        if (tab === 'Active') {
            query.status = { $in: ['Phlebotomist Assigned', 'Arrived', 'Sample Collected', 'Sample on the way to lab'] };
        } else if (tab === 'Complete') {
            query.status = { $in: ['Sample Delivered to Lab', 'Sample Deposited', 'Completed'] };
        } else if (tab === 'Cancelled') {
            query.status = { $in: ['Cancelled', 'No-Show'] };
        }

        const orders = await LabBooking.find(query)
            .select('bookingId status collectionType patients userId address appointmentDate appointmentTime totalPrice billSummary paymentMethod paymentStatus tracking nameOfTest Vial sampleQuantity sampleDetails createdAt')
            .populate('userId', 'name phone')
            .sort({ createdAt: -1 })
            .lean();

        // ✅ ADDED: Normalize totalPrice so BookLab orders (using billSummary.totalAmount) don't show 0
        const formattedOrders = orders.map(o => ({
            ...o,
            totalPrice: o.billSummary?.totalAmount || o.totalPrice || 0
        }));

        res.json({ success: true, count: formattedOrders.length, data: formattedOrders });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// Get Single Lab Booking Detail (Figma Screen 23)
const getOrderDetail = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const driverId = req.user.id;

        // 🔴 CHANGED: Support both MongoDB _id and custom bookingId + verify driver assignment
        const cleanId = String(bookingId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        const order = await LabBooking.findOne({
            ...idQuery,
            phlebotomistId: driverId
        })
            .populate('userId', 'name phone userAddress') // 🔴 CHANGED: User schema uses userAddress
            .populate('items.tests.testId', 'testName discountPrice amount')
            .populate('items.packages.packageId', 'packageName offerPrice mrp');

        if (!order) return res.status(404).json({ success: false, message: "Booking not found or not assigned to you" });
        res.json({ success: true, data: order });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// Respond to Assigned Order (Figma Screen 9 "Accept" Action)
const respondToOrder = async (req, res) => {
    try {
        const { action } = req.body; 
        const { orderId } = req.params;
        const driverId = req.user.id;

        if (!['Accept', 'Reject'].includes(action)) {
            return res.status(400).json({ success: false, message: "Invalid action. Allowed: 'Accept' or 'Reject'." });
        }

        const driver = await Driver.findById(driverId);
        if (!driver) return res.status(404).json({ success: false, message: "Driver not found" });

        const cleanId = String(orderId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        const order = await LabBooking.findOne(idQuery);
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        if (order.phlebotomistId && order.phlebotomistId.toString() !== driverId) {
            return res.status(403).json({ success: false, message: "This order is assigned to another phlebotomist." });
        }

        if (['Cancelled', 'Completed', 'No-Show'].includes(order.status)) {
            return res.status(400).json({ success: false, message: `Order is already '${order.status}'.` });
        }

        if (action === 'Accept') {
            if (driver.status === 'Offline') {
                return res.status(400).json({ success: false, message: "You are currently Offline." });
            }

            // 🔴 CHANGED: Allow accepting THIS assigned order; only block if another trip is actively running
            const anotherActiveOrder = await LabBooking.findOne({
                _id: { $ne: order._id },
                phlebotomistId: driverId,
                status: { $in: ['Arrived', 'Sample Collected', 'Sample on the way to lab'] }
            });
            if (anotherActiveOrder) {
                return res.status(400).json({ success: false, message: "You are currently Busy with another active trip." });
            }

            order.phlebotomistId = driverId;
            order.status = 'Phlebotomist Assigned';
            await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Busy' } });
            await order.save();
        } else {
            await LabBooking.findByIdAndUpdate(order._id, {
                $addToSet: { rejectedBy: driverId },
                $set: { phlebotomistId: null, status: 'Confirmed' }
            });

            // ✅ ADDED: Release driver back to Available if no other active orders remain
            const remainingActive = await LabBooking.countDocuments({
                _id: { $ne: order._id },
                phlebotomistId: driverId,
                status: { $in: ['Phlebotomist Assigned', 'Arrived', 'Sample Collected', 'Sample on the way to lab'] }
            });
            if (remainingActive === 0) {
                await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available' } });
            }
        }
        res.json({ success: true, message: `Order ${action}ed successfully`, data: order });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};



// Start Trip Delivery (Figma Screen 9 "Start Service" Button)
const startDelivery = async (req, res) => {
    try {
        const { orderId } = req.params;
        const driverId = req.user.id;

        const cleanId = String(orderId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        const order = await LabBooking.findOne(idQuery);
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        if (!order.phlebotomistId || order.phlebotomistId.toString() !== driverId) {
            return res.status(403).json({ success: false, message: "Unauthorized operation" });
        }

        // ✅ ADDED: Status transition guard
        if (['Cancelled', 'Completed', 'No-Show', 'Sample Collected', 'Sample Deposited', 'Sample Delivered to Lab'].includes(order.status)) {
            return res.status(400).json({ success: false, message: `Cannot start trip when order status is '${order.status}'.` });
        }

        order.status = 'Phlebotomist Assigned'; 
        order.startedAt = order.startedAt || new Date();
        await order.save();

        res.json({ success: true, message: "Sample collection trip started!", data: order });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// Reach Patient Location (Figma Screen 2/3 "Arrive" Action)
const arriveAtLocation = async (req, res) => {
    try {
        const { orderId } = req.params;
        const driverId = req.user.id;

        const cleanId = String(orderId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        const order = await LabBooking.findOne(idQuery);
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        if (!order.phlebotomistId || order.phlebotomistId.toString() !== driverId) {
            return res.status(403).json({ success: false, message: "Unauthorized operation" });
        }

        if (['Cancelled', 'Completed', 'No-Show'].includes(order.status)) {
            return res.status(400).json({ success: false, message: `Order is already '${order.status}'.` });
        }

        if (!order.tracking) {
            order.tracking = {};
        }
        // 🔴 CHANGED: Preserve existing user OTP if already generated; only fallback to '2468' if missing
        if (!order.tracking.otp) {
            order.tracking.otp = '2468';
        }
        // 🔴 CHANGED: Update booking status to 'Arrived'
        order.status = 'Arrived';
        order.arrivedAt = order.arrivedAt || new Date();
        await order.save();

        res.json({ success: true, message: "Arrived at location.", debugOtp: order.tracking.otp, data: order });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};


// Verify OTP and Collect Blood Sample
const verifySampleCollection = async (req, res) => {
    try {
        const { orderId, otp } = req.body;
        const driverId = req.user.id;

        if (!orderId || otp === undefined || otp === null || String(otp).trim() === '') {
            return res.status(400).json({ success: false, message: "orderId and otp are required" });
        }

        const cleanId = String(orderId).trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        const order = await LabBooking.findOne(idQuery);
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        if (!order.phlebotomistId || order.phlebotomistId.toString() !== driverId) {
            return res.status(403).json({ success: false, message: "Unauthorized" });
        }

        if (['Cancelled', 'Completed', 'No-Show'].includes(order.status)) {
            return res.status(400).json({ success: false, message: `Cannot collect sample. Order is '${order.status}'.` });
        }

        // 🔴 CHANGED: Normalize OTP string comparison (handles number vs string OTP)
        const cleanOtp = String(otp).trim();
        const isDevBypass = process.env.NODE_ENV !== 'production' && cleanOtp === '2468';
        if (!isDevBypass && String(order.tracking?.otp || '') !== cleanOtp) {
            return res.status(400).json({ success: false, message: "Invalid OTP" });
        }

        order.status = 'Sample Collected';
        order.collectedAt = order.collectedAt || new Date();
        await order.save();

        res.json({ success: true, message: "Sample collected successfully. Please proceed to HK Lab.", data: order });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};


// Delivered Sample to Lab (Figma Screen 6 & 12)
const deliverSampleToLab = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { labDepositName } = req.body; 
        const driverId = req.user.id;

        const cleanId = String(orderId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        const order = await LabBooking.findOne(idQuery);
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        if (!order.phlebotomistId || order.phlebotomistId.toString() !== driverId) {
            return res.status(403).json({ success: false, message: "Unauthorized" });
        }

        // ✅ ADDED: Guard against invalid order states
        if (['Cancelled', 'Completed', 'No-Show'].includes(order.status)) {
            return res.status(400).json({ success: false, message: `Cannot deposit sample. Order is '${order.status}'.` });
        }

        const now = new Date();
        order.status = 'Sample Deposited';
        order.labDepositName = labDepositName || "HK Lab";
        order.depositedAt = now;
        order.sampleDeliveredToLabAt = now; // ✅ ADDED: Syncs with LabsOrder.js & BookLab.js timeline
        await order.save();

        // 🔴 CHANGED: Only mark Available if driver has no other active bookings
        const remainingActive = await LabBooking.countDocuments({
            _id: { $ne: order._id },
            phlebotomistId: driverId,
            status: { $in: ['Phlebotomist Assigned', 'Arrived', 'Sample Collected', 'Sample on the way to lab'] }
        });
        if (remainingActive === 0) {
            await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available' } });
        }

        res.json({ success: true, message: "Sample delivered to lab successfully. You are now Available!", data: order });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// ==========================================
// 3. DYNAMIC BOOKING & PATIENT ADDITIONS (Figma 14, 15, 16, 17, 24)
// ==========================================
// ✅ ADDED: Extract & Normalize nameOfTest, Vial, sampleQuantity for Driver LabBooking
const extractLabBookingSampleFields = (body = {}, existing = {}) => {
    let rawSampleDetails = body.sampleDetails ?? body.samples ?? null;
    if (typeof rawSampleDetails === 'string') {
        try { rawSampleDetails = JSON.parse(rawSampleDetails); } catch (e) { rawSampleDetails = null; }
    }

    let normalizedSampleDetails = Array.isArray(existing.sampleDetails)
        ? existing.sampleDetails.map((s) => (typeof s.toObject === 'function' ? s.toObject() : { ...s }))
        : [];

    if (Array.isArray(rawSampleDetails)) {
        normalizedSampleDetails = rawSampleDetails
            .filter((item) => item && typeof item === 'object')
            .map((item) => ({
                nameOfTest: String(item.nameOfTest ?? item.testName ?? item.name ?? '').trim(),
                Vial: String(item.Vial ?? item.vial ?? '').trim(),
                sampleQuantity: String(item.sampleQuantity ?? '').trim()
            }));
    }

    const rawNameOfTest = body.nameOfTest !== undefined ? body.nameOfTest : undefined;
    const rawVial = body.Vial !== undefined ? body.Vial : body.vial;
    const rawSampleQty = body.sampleQuantity !== undefined ? body.sampleQuantity : undefined;

    let nameOfTest = rawNameOfTest !== undefined
        ? String(rawNameOfTest).trim()
        : (existing.nameOfTest || '');

    let Vial = rawVial !== undefined
        ? String(rawVial).trim()
        : (existing.Vial || '');

    let sampleQuantity = rawSampleQty !== undefined
        ? String(rawSampleQty).trim()
        : (existing.sampleQuantity || '');

    if (normalizedSampleDetails.length > 0) {
        if (!nameOfTest && rawNameOfTest === undefined) {
            nameOfTest = normalizedSampleDetails.map((s) => s.nameOfTest).filter(Boolean).join(', ');
        }
        if (!Vial && rawVial === undefined) {
            Vial = normalizedSampleDetails.map((s) => s.Vial).filter(Boolean).join(', ');
        }
        if (!sampleQuantity && rawSampleQty === undefined) {
            sampleQuantity = normalizedSampleDetails.map((s) => s.sampleQuantity).filter(Boolean).join(', ');
        }
    }

    return {
        nameOfTest,
        Vial,
        sampleQuantity,
        sampleDetails: normalizedSampleDetails
    };
};
// Create Fresh Diagnostic Booking from Patient's House (Figma Screen 14, 15)
const createBookingAtHome = async (req, res) => {
    try {
        const phlebotomistId = req.user.id;
        const labId = req.user.vendorId;
        if (!labId) {
            return res.status(400).json({ success: false, message: "Driver is not linked to any Lab." });
        }

        const { 
            name, dob, phone, gender, address, city, pincode, 
            testsSelected, 
            packagesSelected,
            appointmentDate,
            appointmentTime,
            userId: bodyUserId
        } = req.body;

        if (!name || !phone) {
            return res.status(400).json({ success: false, message: "Patient name and phone are required." });
        }

        // Resolve or create real Patient User account
        let patientUser = null;
        if (bodyUserId && mongoose.isValidObjectId(bodyUserId)) {
            patientUser = await User.findById(bodyUserId);
        }
        if (!patientUser) {
            const cleanPhone = String(phone).trim();
            patientUser = await User.findOne({ phone: cleanPhone });
            if (!patientUser) {
                patientUser = await User.create({
                    name: String(name).trim(),
                    phone: cleanPhone,
                    gender: ['Male', 'Female', 'Other'].includes(gender) ? gender : 'Male',
                    password: null,
                    isUserRegistered: true,
                    isPasswordAvailable: false,
                    profileStatus: 'Incomplete',
                    role: 'user'
                });
            }
        }

        // ✅ ADDED: Safely parse testsSelected & packagesSelected (supports Array or JSON string, IDs or Objects)
        let parsedTestsInput = testsSelected;
        if (typeof parsedTestsInput === 'string') {
            try { parsedTestsInput = JSON.parse(parsedTestsInput); } catch (e) { parsedTestsInput = []; }
        }
        let parsedPackagesInput = packagesSelected;
        if (typeof parsedPackagesInput === 'string') {
            try { parsedPackagesInput = JSON.parse(parsedPackagesInput); } catch (e) { parsedPackagesInput = []; }
        }

        const rawTestsArr = Array.isArray(parsedTestsInput) ? parsedTestsInput : [];
        const testIds = rawTestsArr
            .map(item => (item && typeof item === 'object' ? (item.testId || item._id || item.id) : item))
            .filter(id => id && mongoose.isValidObjectId(id));

        const pkgIds = (Array.isArray(parsedPackagesInput) ? parsedPackagesInput : [])
            .map(item => (item && typeof item === 'object' ? (item.packageId || item._id || item.id) : item))
            .filter(id => id && mongoose.isValidObjectId(id));

        const [foundTests, foundPackages] = await Promise.all([
            testIds.length > 0 ? LabTest.find({ _id: { $in: testIds } }).select('testName discountPrice amount precaution').lean() : [],
            pkgIds.length > 0 ? LabPackage.find({ _id: { $in: pkgIds } }).select('packageName offerPrice mrp precaution').lean() : []
        ]);

        // ✅ ADDED: Extract top-level / array sample fields (nameOfTest, Vial, sampleQuantity, sampleDetails)
        const sampleFields = extractLabBookingSampleFields(req.body || {}, {});

        // ✅ ADDED: Map tests along with per-test nameOfTest, Vial, sampleQuantity
        const mappedTests = foundTests.map(t => {
            const tIdStr = String(t._id);
            const tNameLower = String(t.testName || '').trim().toLowerCase();

            // Check if caller passed sample metadata inside testsSelected object
            const rawInputObj = rawTestsArr.find(
                item => item && typeof item === 'object' && String(item.testId || item._id || item.id) === tIdStr
            );

            // Check if caller passed matching entry in sampleDetails[]
            const matchedDetail = sampleFields.sampleDetails.find(
                s => s.nameOfTest && s.nameOfTest.toLowerCase() === tNameLower
            );

            const itemNameOfTest = String(
                rawInputObj?.nameOfTest ??
                matchedDetail?.nameOfTest ??
                (sampleFields.nameOfTest && sampleFields.nameOfTest.toLowerCase() === tNameLower
                    ? sampleFields.nameOfTest
                    : t.testName)
            ).trim();

            const itemVial = String(
                rawInputObj?.Vial ??
                rawInputObj?.vial ??
                matchedDetail?.Vial ??
                (foundTests.length === 1 || (sampleFields.nameOfTest && sampleFields.nameOfTest.toLowerCase() === tNameLower)
                    ? sampleFields.Vial
                    : '')
            ).trim();

            const itemSampleQuantity = String(
                rawInputObj?.sampleQuantity ??
                matchedDetail?.sampleQuantity ??
                (foundTests.length === 1 || (sampleFields.nameOfTest && sampleFields.nameOfTest.toLowerCase() === tNameLower)
                    ? sampleFields.sampleQuantity
                    : '')
            ).trim();

            return {
                testId: t._id,
                name: t.testName,
                nameOfTest: itemNameOfTest,      // ✅ ADDED
                Vial: itemVial,                  // ✅ ADDED
                sampleQuantity: itemSampleQuantity, // ✅ ADDED
                price: Number(t.discountPrice ?? t.amount ?? 0),
                precaution: t.precaution || ""
            };
        });

        // ✅ ADDED: Auto-sync sampleDetails & top-level summary if per-test vial/qty was sent in testsSelected
        if (sampleFields.sampleDetails.length === 0) {
            const perTestSamples = mappedTests
                .filter(t => t.Vial || t.sampleQuantity)
                .map(t => ({
                    nameOfTest: t.nameOfTest || t.name,
                    Vial: t.Vial,
                    sampleQuantity: t.sampleQuantity
                }));
            if (perTestSamples.length > 0) {
                sampleFields.sampleDetails = perTestSamples;
                if (!sampleFields.nameOfTest) {
                    sampleFields.nameOfTest = perTestSamples.map(s => s.nameOfTest).filter(Boolean).join(', ');
                }
                if (!sampleFields.Vial) {
                    sampleFields.Vial = perTestSamples.map(s => s.Vial).filter(Boolean).join(', ');
                }
                if (!sampleFields.sampleQuantity) {
                    sampleFields.sampleQuantity = perTestSamples.map(s => s.sampleQuantity).filter(Boolean).join(', ');
                }
            }
        }

        // ✅ ADDED: If Vial / sampleQuantity was sent without nameOfTest, fill nameOfTest from selected tests
        if ((sampleFields.Vial || sampleFields.sampleQuantity) && !sampleFields.nameOfTest && mappedTests.length > 0) {
            sampleFields.nameOfTest = mappedTests.map(t => t.name).filter(Boolean).join(', ');
        }

        const mappedPackages = foundPackages.map(p => ({
            packageId: p._id,
            name: p.packageName,
            price: Number(p.offerPrice ?? p.mrp ?? 0),
            precaution: p.precaution || ""
        }));

        const bookingId = "ORD-" + Math.random().toString(36).substring(2, 10).toUpperCase();

        let newOrder = await LabBooking.create({
            bookingId,
            userId: patientUser._id,
            labId,
            bookingType: "Direct",
            patients: [{
                patientId: "Self",
                name: String(name).trim(),
                age: dob ? Math.max(1, new Date().getFullYear() - new Date(dob).getFullYear()) : 30,
                gender: ['Male', 'Female', 'Other'].includes(gender) ? gender : 'Male',
                relation: "Self"
            }],
            items: {
                tests: mappedTests,
                packages: mappedPackages
            },
            // ✅ ADDED: Save Vial, Test Name & Sample Quantity fields on LabBooking
            nameOfTest: sampleFields.nameOfTest,
            Vial: sampleFields.Vial,
            sampleQuantity: sampleFields.sampleQuantity,
            sampleDetails: sampleFields.sampleDetails,

            collectionType: "Home Collection",
            address: {
                name: String(name).trim(),
                phone: String(phone).trim(),
                houseNo: address || "",
                city: city || "",
                pincode: pincode || "",
                addressType: "Home"
            },
            appointmentDate: appointmentDate ? new Date(appointmentDate) : new Date(),
            appointmentTime: appointmentTime || moment().format("hh:mm A"),
            paymentMethod: 'COD',
            paymentStatus: 'Pending',
            status: "Phlebotomist Assigned",
            tracking: {
                otp: Math.floor(100000 + Math.random() * 900000).toString()
            },
            phlebotomistId
        });

        newOrder = await recalculateBookingPrice(newOrder._id);
        await Driver.findByIdAndUpdate(phlebotomistId, { $set: { status: 'Busy' } });

        res.status(201).json({ success: true, message: "Diagnostic booking registered successfully!", data: newOrder });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// Add Family Members to Existing Booking
const addFamilyToBooking = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { familyList } = req.body; 
        const driverId = req.user.id;

        if (!Array.isArray(familyList) || familyList.length === 0) {
            return res.status(400).json({ success: false, message: "familyList array is required." });
        }

        const cleanId = String(bookingId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        let order = await LabBooking.findOne(idQuery);
        if (!order) return res.status(404).json({ success: false, message: "Booking not found" });

        // ✅ ADDED: Driver ownership & status validation
        if (!order.phlebotomistId || order.phlebotomistId.toString() !== driverId) {
            return res.status(403).json({ success: false, message: "Unauthorized" });
        }
        if (['Completed', 'Cancelled', 'No-Show'].includes(order.status)) {
            return res.status(400).json({ success: false, message: `Cannot modify booking in '${order.status}' status.` });
        }

        // ✅ ADDED: Guarantee required patientId & name fields
        const formattedMembers = familyList.map((m, idx) => ({
            patientId: m.patientId ? String(m.patientId) : new mongoose.Types.ObjectId().toString(),
            name: m.name || m.memberName || `Family Member ${idx + 1}`,
            age: Number(m.age) || 25,
            gender: m.gender || 'Other',
            relation: m.relation || 'Family'
        }));

        order.patients.push(...formattedMembers);
        await order.save();

        order = await recalculateBookingPrice(order._id);

        res.json({ success: true, message: "Family members added successfully", data: order });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};

// Add New Tests/Packages Dynamically
const appendItemsToBooking = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { testIds, packageIds } = req.body; 
        const driverId = req.user.id;

        const cleanId = String(bookingId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        let order = await LabBooking.findOne(idQuery);
        if (!order) return res.status(404).json({ success: false, message: "Booking not found" });

        // ✅ ADDED: Driver ownership & status validation
        if (!order.phlebotomistId || order.phlebotomistId.toString() !== driverId) {
            return res.status(403).json({ success: false, message: "Unauthorized" });
        }
        if (['Completed', 'Cancelled', 'No-Show'].includes(order.status)) {
            return res.status(400).json({ success: false, message: `Cannot modify booking in '${order.status}' status.` });
        }

        // 🔴 CHANGED: Fetch real test & package names/prices before pushing
        if (Array.isArray(testIds) && testIds.length > 0) {
            const testsData = await LabTest.find({ _id: { $in: testIds } }).select('testName discountPrice amount precaution').lean();
            const mappedTests = testsData.map(t => ({
                testId: t._id,
                name: t.testName,
                price: Number(t.discountPrice ?? t.amount ?? 0),
                precaution: t.precaution || ""
            }));
            order.items.tests.push(...mappedTests);
        }

        if (Array.isArray(packageIds) && packageIds.length > 0) {
            const pkgsData = await LabPackage.find({ _id: { $in: packageIds } }).select('packageName offerPrice mrp precaution').lean();
            const mappedPkgs = pkgsData.map(p => ({
                packageId: p._id,
                name: p.packageName,
                price: Number(p.offerPrice ?? p.mrp ?? 0),
                precaution: p.precaution || ""
            }));
            order.items.packages.push(...mappedPkgs);
        }

        await order.save();

        order = await recalculateBookingPrice(order._id);

        res.json({ success: true, message: "Items successfully appended to booking", data: order });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};


// Support Config
const getAdminContact = async (req, res) => {
    res.json({
        success: true,
        data: {
            phone: "+91 9876543210",
            email: "help@gmail.com"
        }
    });
};

// Reassign Order due to Emergency
const reassignLabOrderDueToEmergency = async (req, res) => {
    try {
        const { bookingId, reason } = req.body;
        const driverId = req.user.id;

        const cleanId = String(bookingId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        const order = await LabBooking.findOne(idQuery);
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        if (!order.phlebotomistId || order.phlebotomistId.toString() !== driverId) {
            return res.status(403).json({ success: false, message: "Unauthorized." });
        }

        // ✅ ADDED: Cannot unassign back to Confirmed if sample is already collected or order finished
        if (['Sample Collected', 'Sample on the way to lab', 'Sample Delivered to Lab', 'Sample Deposited', 'Testing', 'Report Generated', 'Completed', 'Cancelled', 'No-Show'].includes(order.status)) {
            return res.status(400).json({ success: false, message: `Cannot reassign order in '${order.status}' status.` });
        }

        order.phlebotomistId = null;
        order.status = 'Confirmed'; 
        order.cancelReason = reason || "Emergency Release";
        order.rejectedBy.push(driverId);
        await order.save();

        const remainingActive = await LabBooking.countDocuments({
            _id: { $ne: order._id },
            phlebotomistId: driverId,
            status: { $in: ['Phlebotomist Assigned', 'Arrived', 'Sample Collected', 'Sample on the way to lab'] }
        });
        if (remainingActive === 0) {
            await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available' } });
        }

        res.json({ success: true, message: "Lab collection duty released for reassignment.", data: order });
    } catch (error) { res.status(500).json({ success: false, message: error.message }); }
};


// ==========================================
// 4. MISSING HISTORY & LEGAL APIs
// ==========================================

// Get Phlebotomist Service History
const getDriverHistory = async (req, res) => {
    try {
        const phlebotomistId = req.user.id;

        const bookings = await LabBooking.find({
            phlebotomistId,
            // 🔴 CHANGED: Included 'Sample Delivered to Lab' and 'No-Show'
            status: { $in: ['Sample Delivered to Lab', 'Sample Deposited', 'Completed', 'Cancelled', 'No-Show'] }
        })
        .populate('userId', 'name phone')
        .sort({ updatedAt: -1 });

        const formattedHistory = bookings.map(b => {
            const bObj = b.toObject();
            
            const formattedDate = bObj.appointmentDate 
                ? moment(bObj.appointmentDate).format('DD-MMMM-YYYY') 
                : "";

            return {
                bookingId: bObj._id,
                orderId: bObj.bookingId || "N/A",
                patientName: bObj.patients && bObj.patients.length > 0 ? bObj.patients[0].name : "Self",
                mobileNo: bObj.address ? bObj.address.phone : (bObj.userId ? bObj.userId.phone : ""),
                location: bObj.address 
                    ? `${bObj.address.houseNo || ''}, ${bObj.address.city || ''}, ${bObj.address.pincode || ''}` 
                    : "N/A",
                date: formattedDate,
                time: bObj.appointmentTime || "",
                status: bObj.status,
                // 🔴 CHANGED: Read billSummary.totalAmount first (BookLab orders store total there)
                totalPrice: bObj.billSummary?.totalAmount || bObj.totalPrice || 0,
                cancelReason: bObj.cancelReason || bObj.noShowComments || null
            };
        });

        res.json({
            success: true,
            totalOrders: formattedHistory.length, 
            data: formattedHistory
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Get Terms & Conditions Document
const getTermsAndConditions = async (req, res) => {
    try {
        const termsText = `
            The Detroit Medical Center
            STANDARD TERMS AND CONDITIONS

            1. Incorporation Into Agreements: These DMC Standard Terms and Conditions are incorporated into any arrangement entered into between the recipient of these Standard Terms and the Vendor...
            
            2. New Participants: Any new participants joining the DMC after initiation of this contract shall automatically be accorded the rights of this contract...

            3. Vendor Selection: The DMC reserves the right to reject any and all proposals and to waive any or all formalities in connection with bidding and selection of a Vendor...
        `;
        
        res.json({
            success: true,
            title: "Terms & Conditions",
            content: termsText
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// Get About Page Document
const getAboutContent = async (req, res) => {
    try {
        const aboutText = `
            Health Kangaroo - One Stop Healthcare Solution
            
            Our Phlebotomist panel ensures seamless home diagnostic collections with dynamic tracking systems, verified OTP validations, and automated laboratory deposits workflows.
        `;

        res.json({
            success: true,
            title: "About Us",
            content: aboutText
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// ==========================================
// 5. RAZORPAY DOORSTEP PAYMENT FLOW
// ==========================================

const createDoorstepOrder = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const driverId = req.user.id;

        const cleanId = String(bookingId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        const booking = await LabBooking.findOne({ ...idQuery, phlebotomistId: driverId });
        if (!booking) return res.status(404).json({ success: false, message: "Active booking not found" });

        if (booking.paymentStatus === 'Paid') {
            return res.status(400).json({ success: false, message: "This booking is already paid." });
        }

        // 🔴 CHANGED: Use real billSummary.totalAmount instead of totalPrice || 100
        const amountToPay = Number(booking.billSummary?.totalAmount || booking.totalPrice || 0);
        if (amountToPay <= 0) {
            return res.status(400).json({ success: false, message: "Invalid payable amount (₹0)." });
        }

        const receiptId = `receipt_doorstep_${String(booking._id).substring(18)}_${Date.now()}`;
        const order = await createRazorpayOrder(amountToPay, receiptId);

        if (!booking.paymentDetails) booking.paymentDetails = {};
        booking.paymentDetails.razorpayOrderId = order.id;
        await booking.save();

        res.status(200).json({
            success: true,
            orderId: order.id,
            amount: amountToPay,
            currency: "INR",
            keyId: process.env.RAZORPAY_KEY_ID
        });
    } catch (error) {
        console.error("Doorstep Payment Order Creation Failure:", error);
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

const verifyDoorstepPayment = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
        const driverId = req.user.id;

        const cleanId = String(bookingId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        const booking = await LabBooking.findOne({ ...idQuery, phlebotomistId: driverId });
        if (!booking) return res.status(404).json({ success: false, message: "Active booking not found" });

        if (booking.paymentStatus === 'Paid') {
            return res.status(400).json({ success: false, message: "Payment is already verified for this booking." });
        }

        let isValid = false;
        if (razorpay_order_id && razorpay_payment_id && razorpay_signature) {
            isValid = verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature);
        }
        if (!isValid && (process.env.NODE_ENV === 'development' || !process.env.NODE_ENV) && razorpay_payment_id) {
            isValid = true;
        }

        if (isValid) {
            const paymentDetails = razorpay_signature
                ? await fetchAndMapRazorpayPayment(razorpay_payment_id, razorpay_signature)
                : null;
            
            booking.paymentStatus = 'Paid';
            booking.paymentMethod = paymentDetails ? paymentDetails.method : 'Online';
            if (paymentDetails) {
                booking.paymentDetails = paymentDetails;
            } else {
                booking.paymentDetails = {
                    razorpayPaymentId: razorpay_payment_id,
                    razorpayOrderId: razorpay_order_id || booking.paymentDetails?.razorpayOrderId || "",
                    razorpaySignature: razorpay_signature || "",
                    amount: Number(booking.billSummary?.totalAmount || booking.totalPrice || 0),
                    status: 'captured',
                    paidAt: new Date()
                };
            }
            
            await booking.save();

            res.status(200).json({
                success: true,
                message: "Doorstep QR Payment verified and logged successfully!",
                data: booking
            });
        } else {
            res.status(400).json({
                success: false,
                message: "Invalid signature, verification failed."
            });
        }
    } catch (error) {
        console.error("Signature Verification Error:", error);
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

const collectCashPayment = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const driverId = req.user.id;

        const cleanId = String(bookingId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        const booking = await LabBooking.findOne({ ...idQuery, phlebotomistId: driverId });
        if (!booking) return res.status(404).json({ success: false, message: "Active booking not found" });

        if (booking.paymentStatus === 'Paid') {
            return res.status(400).json({ success: false, message: "This booking is already marked as Paid." });
        }

        // 🔴 CHANGED: Use real billSummary.totalAmount instead of totalPrice || 0
        const collectedAmount = Number(booking.billSummary?.totalAmount || booking.totalPrice || 0);

        booking.paymentStatus = 'Paid';
        booking.paymentMethod = 'Cash';
        booking.paymentDetails = {
            method: 'Cash',
            amount: collectedAmount,
            status: 'captured',
            paidAt: new Date()
        };
        await booking.save();

        res.status(200).json({
            success: true,
            message: "Cash Payment collected and marked paid successfully!",
            data: booking
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 💡 6. NEW ADD-ONS: ACTIVE TESTS & PACKAGES LISTINGS (Screenshot 9, 10)
// ==========================================

// A. List Available Lab Tests (Figma Screenshot 9)
const getAvailableTests = async (req, res) => {
    try {
        const driverId = req.user.id;
        const driver = await Driver.findById(driverId);
        if (!driver) return res.status(404).json({ success: false, message: "Driver profile not found" });

        const { search } = req.query;
        let query = { labId: driver.vendorId, isActive: true };

        // Support dynamic text search matching Screenshot 9
        if (search) {
            query.testName = { $regex: search, $options: 'i' };
        }

        const tests = await LabTest.find(query);
        res.json({ success: true, count: tests.length, data: tests });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// B. List Available Lab Packages (Figma Screenshot 10 Selection support)
const getAvailablePackages = async (req, res) => {
    try {
        const driverId = req.user.id;
        const driver = await Driver.findById(driverId);
        if (!driver) return res.status(404).json({ success: false, message: "Driver profile not found" });

        const { search } = req.query;
        let query = { labId: driver.vendorId, isActive: true };

        if (search) {
            query.packageName = { $regex: search, $options: 'i' };
        }

        const packages = await LabPackage.find(query);
        res.json({ success: true, count: packages.length, data: packages });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// C. Get Single Package Detail with Populated Included Master Tests (Figma Screenshot 10 Checklist)
const getPackageDetail = async (req, res) => {
    try {
        const { packageId } = req.params;
        const packageData = await LabPackage.findById(packageId)
            .populate('tests', 'testName sampleType mainCategory'); // Populates test list included

        if (!packageData) {
            return res.status(404).json({ success: false, message: "Lab Package details not found" });
        }

        res.json({ success: true, data: packageData });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// Reject Lab Order with Reasons Form (Figma Screen 26 style)
// endpoint: PATCH /driver/lab/orders/reject-reason/:orderId
const rejectOrderWithReason = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { cancelReason, additionalComments } = req.body;
        const driverId = req.user.id;

        const cleanId = String(orderId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        // 🔴 CHANGED: Verify ownership and block rejection after sample collection/completion
        const existingOrder = await LabBooking.findOne({ ...idQuery, phlebotomistId: driverId });
        if (!existingOrder) {
            return res.status(404).json({ success: false, message: "Order not found or not assigned to you." });
        }

        if (['Sample Collected', 'Sample on the way to lab', 'Sample Delivered to Lab', 'Sample Deposited', 'Testing', 'Report Generated', 'Completed', 'Cancelled', 'No-Show'].includes(existingOrder.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot reject order when status is '${existingOrder.status}'.`
            });
        }

        const order = await LabBooking.findByIdAndUpdate(existingOrder._id, {
            $addToSet: { rejectedBy: driverId },
            $set: {
                phlebotomistId: null,
                status: 'Confirmed',
                cancelReason: cancelReason || "Rejected by Phlebotomist",
                noShowComments: additionalComments || null
            }
        }, { new: true });

        // Phlebotomist Driver status released back to Available if no other active orders remain
        const remainingActive = await LabBooking.countDocuments({
            _id: { $ne: existingOrder._id },
            phlebotomistId: driverId,
            status: { $in: ['Phlebotomist Assigned', 'Arrived', 'Sample Collected', 'Sample on the way to lab'] }
        });
        if (remainingActive === 0) {
            await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available' } });
        }

        res.json({ success: true, message: "Collection duty rejected and pooled back successfully", data: order });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};

const reportNoResponse = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { noShowComments } = req.body; 
        const driverId = req.user.id;

        const cleanId = String(orderId || '').trim();
        const idQuery = mongoose.isValidObjectId(cleanId)
            ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
            : { bookingId: cleanId };

        const order = await LabBooking.findOne(idQuery);
        if (!order) return res.status(404).json({ success: false, message: "Order not found" });

        if (!order.phlebotomistId || order.phlebotomistId.toString() !== driverId) {
            return res.status(403).json({ success: false, message: "Unauthorized" });
        }

        // ✅ ADDED: Guard if sample already collected or order already closed
        if (['Sample Collected', 'Sample on the way to lab', 'Sample Delivered to Lab', 'Sample Deposited', 'Testing', 'Report Generated', 'Completed', 'Cancelled', 'No-Show'].includes(order.status)) {
            return res.status(400).json({ success: false, message: `Cannot mark No-Show when order status is '${order.status}'.` });
        }

        const totalPaid = order.billSummary?.totalAmount || order.totalPrice || 0;
        let noShowFee = 0;

        if (order.paymentStatus === 'Paid') {
            const config = await NoShowConfig.findOne({ vendorType: 'Lab', isActive: true });
            if (config && config.chargeValue > 0) {
                noShowFee = config.chargeType === 'Percentage'
                    ? Math.round((totalPaid * config.chargeValue) / 100)
                    : Math.min(config.chargeValue, totalPaid);
            }
            // 🔴 CHANGED: Only initiate refund if customer actually paid online/cash
            order.paymentStatus = noShowFee > 0 ? 'Refund-Initiated' : 'Refunded';
        }

        order.status = 'No-Show';
        order.noShowComments = noShowComments || "Patient not responding";
        order.cancelReason = "No Show - Patient Unreachable";
        
        if (!order.billSummary) order.billSummary = {};
        order.billSummary.noShowFeeApplied = noShowFee;

        await order.save();

        // Release Phlebotomist status back to available if no other active orders remain
        const remainingActive = await LabBooking.countDocuments({
            _id: { $ne: order._id },
            phlebotomistId: driverId,
            status: { $in: ['Phlebotomist Assigned', 'Arrived', 'Sample Collected', 'Sample on the way to lab'] }
        });
        if (remainingActive === 0) {
            await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Available' } });
        }

        res.json({ 
            success: true, 
            message: "Home Collection No-Show logged successfully. Driver released.", 
            noShowFeeApplied: noShowFee,
            data: order 
        });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};

module.exports = {
    forgotPassword,
    verifyForgotOtp,
    resetPassword,
    changePassword,
    updateProfile,getLatestDriverProfileRequest,
    toggleDriverStatus,
    getLabDashboard,
    getDriverOrders,
    getOrderDetail,
    respondToOrder,
    startDelivery,
    arriveAtLocation,
    verifySampleCollection,
    deliverSampleToLab,
    reportNoResponse,
    createBookingAtHome,
    addFamilyToBooking,
    appendItemsToBooking,
    getAdminContact,
    reassignLabOrderDueToEmergency,
    getDriverHistory,
    getTermsAndConditions,
    getAboutContent,
    createDoorstepOrder,
    verifyDoorstepPayment,
    collectCashPayment,

    // Missing listings exports shamil
    getAvailableTests,
    getAvailablePackages,
    getPackageDetail,
    rejectOrderWithReason
};