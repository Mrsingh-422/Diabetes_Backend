// controllers/provider/Lab/LabsOrder.js
const LabBooking = require('../../../models/LabBooking');
const Appointment = require('../../../models/Appointment');
const Wallet = require('../../../models/Wallet');
const MasterReportTemplate = require('../../../models/MasterReportTemplate');
const LabPrescriptionRequest = require('../../../models/LabPrescriptionRequest'); 
const MasterLabTest = require('../../../models/MasterLabTest'); 
const LabTest = require('../../../models/LabTest');
const LabPackage = require('../../../models/LabPackage');
const MasterLabPackage = require('../../../models/MasterLabPackage');
const Driver = require('../../../models/Driver');
const Lab = require('../../../models/Lab');
const PDFDocument = require('pdfkit');
const moment = require('moment');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { sendPushNotification } = require('../../../utils/notification'); 
const { deleteFile } = require('../../../utils/fileHandler');
const NoShowConfig = require('../../../models/NoShowConfig');



// Helper: Extract & Normalize nameOfTest, Vial, sampleQuantity for LabBooking / Appointment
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

// @desc    Schedule Lab Test / Sample Collection (Lab, Clinic-Lab & Driver)
// @route   PATCH /provider/labs/schedule-collection/:orderId
// @access  Private (Lab / clinic-lab / driver)
const scheduleLabCollection = async (req, res) => {
    try {
        const userRole = String(req.user?.role || '');
        const isDriver = userRole.toLowerCase() === 'driver';
        const isLabOrClinicLab = ['Lab', 'clinic-lab'].includes(userRole);

        if (!isLabOrClinicLab && !isDriver) {
            return res.status(403).json({
                success: false,
                message: "Access Denied: Only Lab, Clinic Lab, or Lab Driver accounts can schedule test collections."
            });
        }

        if (isDriver && (req.user.vendorType !== 'Lab' || !req.user.vendorId)) {
            return res.status(403).json({
                success: false,
                message: "Access Denied: Only Lab drivers / phlebotomists can schedule lab tests."
            });
        }

        const { orderId } = req.params;
        const body = req.body || {};

        if (!orderId) {
            return res.status(400).json({ success: false, message: "orderId parameter is required." });
        }

        const labObjectId = isDriver
            ? new mongoose.Types.ObjectId(String(req.user.vendorId))
            : new mongoose.Types.ObjectId(String(req.user._id || req.user.id));

        // If Driver is calling, resolve their parent Lab (Lab or clinic-lab) for order lookup
        let effectiveUser = req.user;
        if (isDriver) {
            const parentLab = await Lab.findById(labObjectId)
                .select('_id role isClinic clinicId')
                .lean();

            if (!parentLab) {
                return res.status(404).json({
                    success: false,
                    message: "Associated Lab account for this driver was not found."
                });
            }

            effectiveUser = {
                _id: parentLab._id,
                id: String(parentLab._id),
                role: parentLab.role,
                isClinic: parentLab.isClinic,
                clinicId: parentLab.clinicId
            };
        }

        const resolved = await resolveLabOrderForAssignment(orderId, effectiveUser);

        if (resolved.sourceType === 'UnpaidPrescription') {
            return res.status(400).json({
                success: false,
                message: `Prescription request #${resolved.prescRequest.requestId} is currently '${resolved.prescRequest.status}'. Patient payment must be completed first.`
            });
        }

        if (resolved.sourceType === 'NotFound' || resolved.sourceType === 'MissingConvertedBooking') {
            return res.status(404).json({ success: false, message: "Lab order not found." });
        }

        const now = new Date();
        const targetDateInput = body.scheduledDate || body.appointmentDate;
        const targetTimeInput = body.scheduledTime || body.appointmentTime;
        const currentDriverId = isDriver ? String(req.user._id || req.user.id) : null;

        // --- CASE 1: Clinic-Lab Doctor Referral (Appointment.clinicLabReferral) ---
        if (resolved.sourceType === 'ClinicAppointmentReferral') {
            const appt = resolved.appointment;
            if (!appt.clinicLabReferral) appt.clinicLabReferral = { tests: [] };

            // Driver ownership check: prevent editing another driver's assigned referral
            if (
                isDriver &&
                appt.clinicLabReferral.phlebotomistId &&
                String(appt.clinicLabReferral.phlebotomistId) !== currentDriverId
            ) {
                return res.status(403).json({
                    success: false,
                    message: "Access Denied: This lab referral is assigned to another phlebotomist."
                });
            }

            if (['Cancelled', 'Report-Ready'].includes(appt.clinicLabReferral.status)) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot schedule test. Referral status is already '${appt.clinicLabReferral.status}'.`
                });
            }

            const sampleFields = extractLabBookingSampleFields(body, appt.clinicLabReferral);
            appt.clinicLabReferral.labId = appt.clinicLabReferral.labId || labObjectId;
            appt.clinicLabReferral.acceptanceStatus = 'Accepted';
            appt.clinicLabReferral.respondedAt = appt.clinicLabReferral.respondedAt || now;
            appt.clinicLabReferral.nameOfTest = sampleFields.nameOfTest;
            appt.clinicLabReferral.Vial = sampleFields.Vial;
            appt.clinicLabReferral.sampleQuantity = sampleFields.sampleQuantity;
            appt.clinicLabReferral.sampleDetails = sampleFields.sampleDetails;

            if (Array.isArray(appt.clinicLabReferral.tests) && appt.clinicLabReferral.tests.length > 0) {
                appt.clinicLabReferral.tests.forEach((t) => {
                    const tName = String(t.name || '').trim().toLowerCase();
                    const matchedDetail = sampleFields.sampleDetails.find(
                        (s) => s.nameOfTest && s.nameOfTest.toLowerCase() === tName
                    );
                    if (matchedDetail) {
                        t.nameOfTest = matchedDetail.nameOfTest;
                        t.Vial = matchedDetail.Vial;
                        t.sampleQuantity = matchedDetail.sampleQuantity;
                    } else if (sampleFields.nameOfTest && sampleFields.nameOfTest.toLowerCase() === tName) {
                        t.nameOfTest = sampleFields.nameOfTest;
                        t.Vial = sampleFields.Vial;
                        t.sampleQuantity = sampleFields.sampleQuantity;
                    }
                });
            }

            if (targetDateInput) {
                const parsedDate = moment(targetDateInput, ['YYYY-MM-DD', moment.ISO_8601], true);
                if (!parsedDate.isValid()) {
                    return res.status(400).json({ success: false, message: "Invalid scheduledDate format. Use YYYY-MM-DD." });
                }
                appt.clinicLabReferral.scheduledDate = parsedDate.toDate();
            }
            if (targetTimeInput) {
                appt.clinicLabReferral.scheduledTime = String(targetTimeInput).trim();
            }

            const rawMode = String(body.collectionMode || '').trim().toLowerCase();
            if (['sample-collected', 'samplecollected', 'collected'].includes(rawMode)) {
                appt.clinicLabReferral.collectionMode = 'Sample-Collected';
                appt.clinicLabReferral.status = 'Sample-Collected';
                appt.clinicLabReferral.sampleCollectedAt = now;
            } else if (targetDateInput || targetTimeInput) {
                appt.clinicLabReferral.collectionMode = 'Scheduled-Later';
                appt.clinicLabReferral.status = 'Scheduled';
            }

            if (body.collectionType) {
                const normType = String(body.collectionType).trim().toLowerCase();
                appt.clinicLabReferral.collectionType = ['homecollection', 'home collection', 'home-collection', 'home'].includes(normType)
                    ? 'homeCollection'
                    : 'clinicVisit';
            }

            if (body.notes !== undefined) {
                appt.clinicLabReferral.notes = String(body.notes).trim();
            }

            appt.markModified('clinicLabReferral');
            await appt.save();

            return res.status(200).json({
                success: true,
                message: `Clinic lab test scheduled successfully for #${appt.bookingId}.`,
                data: appt
            });
        }

        // --- CASE 2: Standard / Prescription LabBooking ---
        const booking = resolved.booking;

        // Driver ownership check: allow if assigned to this driver or unassigned
        if (
            isDriver &&
            booking.phlebotomistId &&
            String(booking.phlebotomistId) !== currentDriverId
        ) {
            return res.status(403).json({
                success: false,
                message: "Access Denied: This lab order is assigned to another phlebotomist."
            });
        }

        if (['Cancelled', 'Completed', 'No-Show'].includes(booking.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot schedule test. Order #${booking.bookingId} is already '${booking.status}'.`
            });
        }

        const sampleFields = extractLabBookingSampleFields(body, booking);

        booking.nameOfTest = sampleFields.nameOfTest;
        booking.Vial = sampleFields.Vial;
        booking.sampleQuantity = sampleFields.sampleQuantity;
        booking.sampleDetails = sampleFields.sampleDetails;

        if (Array.isArray(booking.items?.tests) && booking.items.tests.length > 0) {
            booking.items.tests.forEach((t) => {
                const tName = String(t.name || '').trim().toLowerCase();
                const matched = sampleFields.sampleDetails.find(
                    (s) => s.nameOfTest && s.nameOfTest.toLowerCase() === tName
                );
                if (matched) {
                    t.nameOfTest = matched.nameOfTest;
                    t.Vial = matched.Vial;
                    t.sampleQuantity = matched.sampleQuantity;
                } else if (sampleFields.nameOfTest && sampleFields.nameOfTest.toLowerCase() === tName) {
                    t.nameOfTest = sampleFields.nameOfTest;
                    t.Vial = sampleFields.Vial;
                    t.sampleQuantity = sampleFields.sampleQuantity;
                }
            });
        }

        if (targetDateInput) {
            const parsedDate = moment(targetDateInput, ['YYYY-MM-DD', moment.ISO_8601], true);
            if (!parsedDate.isValid()) {
                return res.status(400).json({ success: false, message: "Invalid scheduledDate/appointmentDate format. Use YYYY-MM-DD." });
            }
            booking.appointmentDate = parsedDate.toDate();
        }

        if (targetTimeInput) {
            booking.appointmentTime = String(targetTimeInput).trim();
        }

        if (body.collectionType) {
            const rawCT = String(body.collectionType).trim().toLowerCase();
            if (['home collection', 'homecollection', 'home-collection', 'home'].includes(rawCT)) {
                booking.collectionType = 'Home Collection';
            } else if (['visit lab', 'visitlab', 'clinicvisit', 'walk-in', 'lab visit'].includes(rawCT)) {
                booking.collectionType = 'Visit Lab';
            }
        }

        const rawMode = String(body.collectionMode || '').trim().toLowerCase();
        if (['sample-collected', 'samplecollected', 'collected'].includes(rawMode)) {
            booking.status = 'Sample Collected';
            booking.collectedAt = booking.collectedAt || now;
        } else if (booking.status === 'Pending') {
            booking.status = 'Confirmed';
        }

        const targetPhlebotomistId = body.phlebotomistId || body.driverId;
        if (targetPhlebotomistId) {
            if (!isStrictObjectId(String(targetPhlebotomistId))) {
                return res.status(400).json({ success: false, message: "Invalid phlebotomistId format." });
            }

            if (isDriver && String(targetPhlebotomistId).trim() !== currentDriverId) {
                return res.status(403).json({
                    success: false,
                    message: "Drivers cannot assign orders to another phlebotomist."
                });
            }

            const allowedVendorIds = [labObjectId];
            if (effectiveUser.clinicId && isStrictObjectId(String(effectiveUser.clinicId))) {
                allowedVendorIds.push(new mongoose.Types.ObjectId(String(effectiveUser.clinicId)));
            }
            const driver = await Driver.findOne({
                _id: new mongoose.Types.ObjectId(String(targetPhlebotomistId).trim()),
                vendorId: { $in: allowedVendorIds },
                vendorType: 'Lab',
                isActive: true
            });
            if (!driver || driver.status === 'Offline') {
                return res.status(400).json({ success: false, message: "Phlebotomist not found or is currently Offline." });
            }
            booking.phlebotomistId = driver._id;
            if (booking.status !== 'Sample Collected') {
                booking.status = 'Phlebotomist Assigned';
            }
            if (!booking.tracking || !booking.tracking.otp) {
                booking.tracking = { otp: Math.floor(100000 + Math.random() * 900000).toString() };
            }
            await Driver.findByIdAndUpdate(driver._id, { $set: { status: 'Busy' } });
        }

        booking.markModified('items');
        await booking.save();

        if (booking.userId) {
            try {
                await sendPushNotification(
                    booking.userId,
                    'user',
                    "Lab Test Scheduled",
                    `Your lab test (${booking.nameOfTest || booking.bookingId}) has been scheduled for ${moment(booking.appointmentDate).format('DD MMM YYYY')} at ${booking.appointmentTime}.`,
                    { bookingId: booking._id.toString(), orderId: booking.bookingId, type: 'lab_test_scheduled' }
                );
            } catch (e) {}
        }

        return res.status(200).json({
            success: true,
            message: `Lab test scheduled successfully for #${booking.bookingId}.`,
            data: booking
        });

    } catch (error) {
        console.error("scheduleLabCollection Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Mark Sample Collected (Only Standalone Lab & Lab Driver - Lab Visit or Home Collection)
// @route   PATCH /provider/labs/sample-collected/:orderId
// @access  Private (Lab / driver)
const collectLabSample = async (req, res) => {
    try {
        const userRole = String(req.user?.role || '');
        const isDriver = userRole.toLowerCase() === 'driver';
        const isLab = userRole === 'Lab';

        if (!isLab && !isDriver) {
            return res.status(403).json({
                success: false,
                message: "Access Denied: Only standalone Lab or Lab Driver accounts can mark sample collection."
            });
        }

        if (isDriver && (req.user.vendorType !== 'Lab' || !req.user.vendorId)) {
            return res.status(403).json({
                success: false,
                message: "Access Denied: Only Lab drivers / phlebotomists can mark lab sample collection."
            });
        }

        const { orderId } = req.params;
        const body = req.body || {};

        if (!orderId) {
            return res.status(400).json({ success: false, message: "orderId parameter is required." });
        }

        const labObjectId = isDriver
            ? new mongoose.Types.ObjectId(String(req.user.vendorId))
            : new mongoose.Types.ObjectId(String(req.user._id || req.user.id));

        let effectiveUser = req.user;
        if (isDriver) {
            const parentLab = await Lab.findById(labObjectId)
                .select('_id name role isClinic')
                .lean();

            if (!parentLab) {
                return res.status(404).json({
                    success: false,
                    message: "Associated Lab account for this driver was not found."
                });
            }

            if (parentLab.role === 'clinic-lab' || parentLab.isClinic) {
                return res.status(403).json({
                    success: false,
                    message: "Access Denied: Clinic-Lab drivers cannot use this endpoint."
                });
            }

            effectiveUser = {
                _id: parentLab._id,
                id: String(parentLab._id),
                name: parentLab.name,
                role: parentLab.role,
                isClinic: false,
                clinicId: null
            };
        }

        const resolved = await resolveLabOrderForAssignment(orderId, effectiveUser);

        if (resolved.sourceType === 'UnpaidPrescription') {
            return res.status(400).json({
                success: false,
                message: `Prescription request #${resolved.prescRequest.requestId} is currently '${resolved.prescRequest.status}'. Patient payment must be completed first.`
            });
        }

        if (resolved.sourceType === 'NotFound' || resolved.sourceType === 'MissingConvertedBooking' || !resolved.booking) {
            return res.status(404).json({ success: false, message: "Lab order not found." });
        }

        const now = new Date();
        const currentDriverId = isDriver ? String(req.user._id || req.user.id) : null;
        const booking = resolved.booking;

        if (
            isDriver &&
            booking.phlebotomistId &&
            String(booking.phlebotomistId) !== currentDriverId
        ) {
            return res.status(403).json({
                success: false,
                message: "Access Denied: This lab order is assigned to another phlebotomist."
            });
        }

        if (['Cancelled', 'Completed', 'No-Show', 'Testing', 'Report Generated'].includes(booking.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot mark sample collected because order #${booking.bookingId} is already '${booking.status}'.`
            });
        }

        // Optional OTP verification if passed
        const storedBookingOtp = booking.tracking?.otp;
        if (body.otp && storedBookingOtp && String(body.otp).trim() !== String(storedBookingOtp).trim()) {
            return res.status(400).json({
                success: false,
                message: "Invalid verification OTP for sample collection."
            });
        }

        const sampleFields = extractLabBookingSampleFields(body, booking);

        booking.nameOfTest = sampleFields.nameOfTest;
        booking.Vial = sampleFields.Vial;
        booking.sampleQuantity = sampleFields.sampleQuantity;
        booking.sampleDetails = sampleFields.sampleDetails;

        // Sync matching items inside booking.items.tests[]
        if (Array.isArray(booking.items?.tests) && booking.items.tests.length > 0) {
            booking.items.tests.forEach((t) => {
                const tName = String(t.name || '').trim().toLowerCase();
                const matched = sampleFields.sampleDetails.find(
                    (s) => s.nameOfTest && s.nameOfTest.toLowerCase() === tName
                );
                if (matched) {
                    t.nameOfTest = matched.nameOfTest;
                    t.Vial = matched.Vial;
                    t.sampleQuantity = matched.sampleQuantity;
                } else if (sampleFields.nameOfTest && sampleFields.nameOfTest.toLowerCase() === tName) {
                    t.nameOfTest = sampleFields.nameOfTest;
                    t.Vial = sampleFields.Vial;
                    t.sampleQuantity = sampleFields.sampleQuantity;
                }
            });
        }

        if (body.collectionType) {
            const rawCT = String(body.collectionType).trim().toLowerCase();
            if (['home collection', 'homecollection', 'home-collection', 'home'].includes(rawCT)) {
                booking.collectionType = 'Home Collection';
            } else if (['visit lab', 'visitlab', 'clinicvisit', 'walk-in', 'lab visit'].includes(rawCT)) {
                booking.collectionType = 'Visit Lab';
            }
        }

        if (isDriver && !booking.phlebotomistId) {
            booking.phlebotomistId = new mongoose.Types.ObjectId(currentDriverId);
        }

        booking.status = 'Sample Collected';
        booking.collectedAt = booking.collectedAt || now;
        if (!booking.arrivedAt && booking.collectionType === 'Home Collection') {
            booking.arrivedAt = now;
        }

        booking.markModified('items');
        await booking.save();

        const actorName = isDriver ? (req.user.name || 'Phlebotomist') : (req.user.name || 'Diagnostic Lab');

        if (booking.userId) {
            try {
                await sendPushNotification(
                    booking.userId,
                    'user',
                    "Lab Sample Collected",
                    `${actorName} has collected your diagnostic sample (${booking.nameOfTest || booking.bookingId}) for order #${booking.bookingId}.`,
                    {
                        bookingId: booking._id.toString(),
                        orderId: booking.bookingId,
                        status: 'Sample Collected',
                        type: 'lab_sample_collected'
                    }
                );
            } catch (e) {}
        }

        return res.status(200).json({
            success: true,
            message: `Sample marked as 'Sample Collected' for #${booking.bookingId}.`,
            collectedByRole: isDriver ? 'driver' : userRole,
            status: booking.status,
            sampleCollectedAt: booking.collectedAt,
            sampleInfo: {
                nameOfTest: booking.nameOfTest,
                Vial: booking.Vial,
                sampleQuantity: booking.sampleQuantity,
                sampleDetails: booking.sampleDetails
            },
            data: booking
        });
    } catch (error) {
        console.error("collectLabSample Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get Lab Provider Dashboard Stats (Includes in-transit & delivered sample counters)
// @route   GET /provider/labs/dashboard
// @access  Private (Lab)
const getLabStats = async (req, res) => {
    try {
        const labId = req.user.id;

        const [
            totalOrders,
            pendingOrders,
            inTransitSamples,
            inLabTesting,
            completedOrders,
            revenueData
        ] = await Promise.all([
            LabBooking.countDocuments({ labId }),
            LabBooking.countDocuments({ labId, status: { $in: ['Pending', 'Confirmed'] } }),
            
            // 🚨 BUG FIX: Accurately count samples currently on the way to lab
            LabBooking.countDocuments({ 
                labId, 
                status: { $in: ['Sample Collected', 'Sample on the way to lab'] } 
            }),

            // 🚨 BUG FIX: Accurately count samples delivered at lab & under testing
            LabBooking.countDocuments({ 
                labId, 
                status: { $in: ['Sample Delivered to Lab', 'Sample Deposited', 'Testing', 'Report Generated'] } 
            }),

            LabBooking.countDocuments({ labId, status: 'Completed' }),

            LabBooking.aggregate([
                { $match: { labId: new mongoose.Types.ObjectId(labId), status: 'Completed' } },
                { $group: { _id: null, total: { $sum: "$totalPrice" } } }
            ])
        ]);

        const totalRevenue = revenueData.length > 0 ? revenueData[0].total : 0;

        res.status(200).json({
            success: true,
            data: {
                totalOrders,
                pendingOrders,
                inTransitSamples,    // 👈 Samples currently on the way
                inLabTesting,        // 👈 Samples received at lab & testing
                completedOrders,
                totalRevenue
            }
        });
    } catch (error) {
        console.error("Get Lab Stats Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};


// =========================================================================
// 1. GET ORDERS LIST (Lightweight / Card View Summary)
// @route   GET /provider/labs/orders
// @access  Private (Lab)
// =========================================================================
const getOrders = async (req, res) => {
    try {
        const labId = req.user.id;
        const { status, tab, priority, page = 1, limit = 20 } = req.query;

        const pageNum = parseInt(page) || 1;
        const limitNum = parseInt(limit) || 20;
        const skip = (pageNum - 1) * limitNum;

        let query = { labId };

        if (tab === 'Active' || tab === 'In-Progress') {
            query.status = { 
                $in: [
                    'Confirmed', 
                    'Phlebotomist Assigned', 
                    'Arrived', 
                    'Sample Collected', 
                    'Sample on the way to lab', 
                    'Sample Delivered to Lab', 
                    'Sample Deposited', 
                    'Testing', 
                    'Report Generated'
                ] 
            };
        } else if (tab === 'In-Lab') {
            query.status = { $in: ['Sample Delivered to Lab', 'Sample Deposited', 'Testing', 'Report Generated'] };
        } else if (tab === 'Completed') {
            query.status = 'Completed';
        } else if (tab === 'Cancelled') {
            query.status = { $in: ['Cancelled', 'No-Show'] };
        } else if (status && status !== 'All') {
            query.status = status;
        }

        if (priority === 'Rapid') {
            query['billSummary.rapidDeliveryCharge'] = { $gt: 0 };
        }

        const [total, orders] = await Promise.all([
            LabBooking.countDocuments(query),
            LabBooking.find(query)
                .populate('userId', 'name phone email profilePic')
                .populate('phlebotomistId', 'name phone vehicleNumber status')
                .populate('items.tests.testId', 'testName')
                .populate('items.packages.packageId', 'packageName')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limitNum)
                .lean()
        ]);

        const formattedOrders = orders.map(order => {
            const testNames = (order.items?.tests || []).map(t => t.name || t.testId?.testName).filter(Boolean);
            const packageNames = (order.items?.packages || []).map(p => p.name || p.packageId?.packageName).filter(Boolean);
            const allItems = [...testNames, ...packageNames];

            return {
                _id: order._id,
                bookingId: order.bookingId,
                bookingType: order.bookingType,
                collectionType: order.collectionType,
                status: order.status,
                appointmentDate: order.appointmentDate,
                appointmentTime: order.appointmentTime,
                nameOfTest: order.nameOfTest || "",
                Vial: order.Vial || "",
                sampleQuantity: order.sampleQuantity || "",
                sampleDetails: order.sampleDetails || [],
                user: {
                    name: order.userId?.name || "Customer",
                    phone: order.userId?.phone || "",
                    profilePic: order.userId?.profilePic || null
                },
                patientSummary: {
                    primaryPatientName: order.patients?.[0]?.name || "Patient",
                    totalPatients: order.patients?.length || 1
                },
                itemsSummary: {
                    totalItems: allItems.length,
                    displayNames: allItems.slice(0, 2),
                    hasMore: allItems.length > 2
                },
                totalAmount: order.billSummary?.totalAmount || 0,
                paymentMethod: order.paymentMethod,
                paymentStatus: order.paymentStatus,
                isRapid: (order.billSummary?.rapidDeliveryCharge || 0) > 0,
                phlebotomist: order.phlebotomistId ? {
                    _id: order.phlebotomistId._id,
                    name: order.phlebotomistId.name,
                    phone: order.phlebotomistId.phone,
                    status: order.phlebotomistId.status
                } : null,
                createdAt: order.createdAt
            };
        });

        res.status(200).json({
            success: true,
            total,
            count: formattedOrders.length,
            currentPage: pageNum,
            totalPages: Math.ceil(total / limitNum),
            data: formattedOrders
        });
    } catch (error) {
        console.error("Get Lab Orders Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 2. 🌟 NEW API: GET SINGLE ORDER FULL DETAILS (Order Details Screen)
// @route   GET /provider/labs/order-details/:orderId
// @access  Private (Lab)
// =========================================================================
const getOrderDetails = async (req, res) => {
    try {
        const { orderId } = req.params;
        const labId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = {
            labId,
            ...(isObjectId ? { _id: orderId } : { bookingId: String(orderId).trim() })
        };

        const order = await LabBooking.findOne(query)
            .populate('userId', 'name phone email profilePic gender age')
            .populate('phlebotomistId', 'name phone vehicleNumber vehicleType status location profilePic')
            .populate('items.tests.testId', 'testName sampleType discountPrice amount mainCategory reportTime parameters')
            .populate('items.packages.packageId', 'packageName offerPrice mrp sampleTypes reportTime tests')
            .lean();

        if (!order) {
            return res.status(404).json({ 
                success: false, 
                message: "Order not found or you are not authorized to view this booking." 
            });
        }

        res.status(200).json({
            success: true,
            data: order // 👈 Poora detailed schema with breakdown, patients, tracking timestamps etc.
        });
    } catch (error) {
        console.error("Get Order Details Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// 3. ACTION: ACCEPT/REJECT
const handleOrderAction = async (req, res) => {
    try {
        const { action, reason } = req.body; 
        const status = action === 'Rejected' ? 'Cancelled' : 'Confirmed';

        const existingOrder = await LabBooking.findOne({ _id: req.params.orderId, labId: req.user.id });
        if (!existingOrder) {
            return res.status(404).json({ success: false, message: "Order not found." });
        }

        const sampleFields = extractLabBookingSampleFields(req.body || {}, existingOrder);

        const order = await LabBooking.findOneAndUpdate(
            { _id: req.params.orderId, labId: req.user.id },
            {
                $set: {
                    status,
                    cancelReason: reason,
                    nameOfTest: sampleFields.nameOfTest,
                    Vial: sampleFields.Vial,
                    sampleQuantity: sampleFields.sampleQuantity,
                    sampleDetails: sampleFields.sampleDetails
                }
            },
            { new: true }
        );
        res.json({ success: true, message: `Order ${status} successfully`, data: order });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};


// Strict 24-char Hex ObjectId Checker (Prevents 12-char string BSON/CastError)
const isStrictObjectId = (val) => typeof val === 'string' && /^[0-9a-fA-F]{24}$/.test(val.trim());

// SHARED HELPER: Resolves LabBooking (by _id / bookingId), Paid LabPrescriptionRequest (by _id / requestId),
// OR Clinic Lab Doctor-Referred Appointment (for clinic-lab role)
const resolveLabOrderForAssignment = async (orderId, user) => {
    const cleanOrderId = String(orderId).trim();
    const isObjId = isStrictObjectId(cleanOrderId);
    const labObjectId = new mongoose.Types.ObjectId(user._id || user.id);

    // 1. Direct LabBooking lookup (_id OR bookingId like "ORD-RX-D19A87")
    let booking = await LabBooking.findOne({
        labId: labObjectId,
        ...(isObjId
            ? { $or: [{ _id: new mongoose.Types.ObjectId(cleanOrderId) }, { bookingId: cleanOrderId }] }
            : { bookingId: cleanOrderId })
    });

    if (booking) {
        return { sourceType: 'LabBooking', booking };
    }

    // 2. Fallback: LabPrescriptionRequest (_id OR requestId like "HK-LREQ-...")
    const prescRequest = await LabPrescriptionRequest.findOne({
        labId: labObjectId,
        ...(isObjId
            ? { $or: [{ _id: new mongoose.Types.ObjectId(cleanOrderId) }, { requestId: cleanOrderId }] }
            : { requestId: cleanOrderId })
    }).lean();

    if (prescRequest) {
        if (prescRequest.status !== 'Paid') {
            return {
                sourceType: 'UnpaidPrescription',
                prescRequest
            };
        }

        booking = await LabBooking.findOne({
            userId: prescRequest.userId,
            labId: labObjectId,
            bookingType: 'Prescription-Based',
            appointmentDate: prescRequest.appointmentDate,
            appointmentTime: prescRequest.appointmentTime,
            createdAt: { $gte: prescRequest.createdAt }
        }).sort({ createdAt: -1 });

        if (!booking) {
            booking = await LabBooking.findOne({
                userId: prescRequest.userId,
                labId: labObjectId,
                bookingType: 'Prescription-Based',
                createdAt: { $gte: prescRequest.createdAt }
            }).sort({ createdAt: -1 });
        }

        if (booking) {
            return { sourceType: 'LabBooking', booking };
        }
        return { sourceType: 'MissingConvertedBooking', prescRequest };
    }

    // 3. Fallback for Clinic Lab: Doctor-referred Appointment (clinicLabReferral)
    const isClinicLab = user.role === 'clinic-lab' || Boolean(user.isClinic) || Boolean(user.clinicId);
    if (isClinicLab) {
        const apptScopeConditions = [{ 'clinicLabReferral.labId': labObjectId }];
        if (user.clinicId && isStrictObjectId(String(user.clinicId))) {
            apptScopeConditions.push({ clinicId: new mongoose.Types.ObjectId(user.clinicId) });
        }

        const appointment = await Appointment.findOne({
            $and: [
                { $or: apptScopeConditions },
                { 'clinicLabReferral.status': { $ne: 'None' } },
                isObjId
                    ? { $or: [{ _id: new mongoose.Types.ObjectId(cleanOrderId) }, { bookingId: cleanOrderId }] }
                    : { bookingId: cleanOrderId }
            ]
        });

        if (appointment) {
            return { sourceType: 'ClinicAppointmentReferral', appointment };
        }
    }

    return { sourceType: 'NotFound' };
};

// 4. ASSIGN PHLEBOTOMIST (Works for BOTH Lab & Clinic-Lab, Direct + Prescription + Clinic Referral Orders)
// @route   PATCH /provider/labs/assign-staff/:orderId
// @access  Private (Lab / clinic-lab)
const assignStaff = async (req, res) => {
    try {
        if (!['Lab', 'clinic-lab'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: `Access Denied: Only Lab or Clinic Lab accounts can assign phlebotomists.`
            });
        }

        const targetPhlebotomistId = req.body.phlebotomistId || req.body.newPhlebotomistId || req.body.driverId;
        const { orderId } = req.params;
        const labObjectId = new mongoose.Types.ObjectId(req.user._id || req.user.id);

        if (!targetPhlebotomistId || !orderId) {
            return res.status(400).json({
                success: false,
                message: "Phlebotomist ID and Order ID are required."
            });
        }

        if (!isStrictObjectId(String(targetPhlebotomistId))) {
            return res.status(400).json({
                success: false,
                message: "Invalid Phlebotomist ID format."
            });
        }

        const phlebotomistObjectId = new mongoose.Types.ObjectId(String(targetPhlebotomistId).trim());

        const allowedVendorIds = [labObjectId];
        if (req.user.clinicId && isStrictObjectId(String(req.user.clinicId))) {
            allowedVendorIds.push(new mongoose.Types.ObjectId(String(req.user.clinicId)));
        }

        const driver = await Driver.findOne({
            _id: phlebotomistObjectId,
            vendorId: { $in: allowedVendorIds },
            vendorType: 'Lab'
        });

        if (!driver || driver.status === 'Offline' || driver.isActive === false) {
            return res.status(400).json({
                success: false,
                message: "Phlebotomist not found or is currently Offline."
            });
        }

        const resolved = await resolveLabOrderForAssignment(orderId, req.user);

        if (resolved.sourceType === 'UnpaidPrescription') {
            return res.status(400).json({
                success: false,
                message: `Cannot assign phlebotomist yet. Prescription request #${resolved.prescRequest.requestId} is currently '${resolved.prescRequest.status}'. Patient payment must be completed first.`
            });
        }

        if (resolved.sourceType === 'MissingConvertedBooking') {
            return res.status(404).json({
                success: false,
                message: `Converted LabBooking for prescription #${resolved.prescRequest.requestId} was not found.`
            });
        }

        if (resolved.sourceType === 'NotFound') {
            return res.status(404).json({ success: false, message: "Order not found" });
        }

        // --- CASE A: Clinic Lab Doctor-Referred Appointment ---
        if (resolved.sourceType === 'ClinicAppointmentReferral') {
            const appt = resolved.appointment;

            if (['Cancelled', 'Report-Ready'].includes(appt.clinicLabReferral?.status)) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot assign phlebotomist. Referral status is already '${appt.clinicLabReferral.status}'.`
                });
            }

            const oldDriverId = appt.clinicLabReferral.phlebotomistId;
            const sampleFields = extractLabBookingSampleFields(req.body || {}, appt.clinicLabReferral);

            appt.clinicLabReferral.labId = appt.clinicLabReferral.labId || labObjectId;
            appt.clinicLabReferral.phlebotomistId = phlebotomistObjectId;
            appt.clinicLabReferral.nameOfTest = sampleFields.nameOfTest;
            appt.clinicLabReferral.Vial = sampleFields.Vial;
            appt.clinicLabReferral.sampleQuantity = sampleFields.sampleQuantity;
            appt.clinicLabReferral.sampleDetails = sampleFields.sampleDetails;

            if (!appt.clinicLabReferral.collectionType) {
                appt.clinicLabReferral.collectionType = 'homeCollection';
            }
            if (!appt.clinicLabReferral.collectionMode) {
                appt.clinicLabReferral.collectionMode = 'Scheduled-Later';
            }
            if (!appt.clinicLabReferral.homeCollectionTracking) {
                appt.clinicLabReferral.homeCollectionTracking = {};
            }
            appt.clinicLabReferral.homeCollectionTracking.status = 'Assigned';
            appt.clinicLabReferral.homeCollectionTracking.assignedAt = new Date();
            if (!appt.clinicLabReferral.homeCollectionTracking.otp) {
                appt.clinicLabReferral.homeCollectionTracking.otp = String(Math.floor(1000 + Math.random() * 9000));
            }

            appt.markModified('clinicLabReferral');
            await appt.save();
            await Driver.findByIdAndUpdate(phlebotomistObjectId, { $set: { status: 'Busy' } });

            if (oldDriverId && String(oldDriverId) !== String(phlebotomistObjectId)) {
                const activeOld = await LabBooking.countDocuments({
                    phlebotomistId: oldDriverId,
                    status: { $in: ['Phlebotomist Assigned', 'Arrived', 'Sample Collected', 'Sample on the way to lab'] }
                });
                if (activeOld === 0) {
                    await Driver.findByIdAndUpdate(oldDriverId, { $set: { status: 'Available' } });
                }
            }

            return res.status(200).json({
                success: true,
                message: `Phlebotomist ${driver.name} assigned successfully for clinic referral #${appt.bookingId}.`,
                data: appt
            });
        }

        // --- CASE B: Standard / Prescription LabBooking ---
        const booking = resolved.booking;

        if (['Cancelled', 'Completed', 'No-Show'].includes(booking.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot assign phlebotomist. Order #${booking.bookingId} is already '${booking.status}'.`
            });
        }

        const oldPhlebotomistId = booking.phlebotomistId;
        const sampleFields = extractLabBookingSampleFields(req.body || {}, booking);

        const updateFields = {
            phlebotomistId: phlebotomistObjectId,
            status: 'Phlebotomist Assigned',
            nameOfTest: sampleFields.nameOfTest,
            Vial: sampleFields.Vial,
            sampleQuantity: sampleFields.sampleQuantity,
            sampleDetails: sampleFields.sampleDetails
        };

        if (!booking.tracking || !booking.tracking.otp) {
            updateFields['tracking.otp'] = Math.floor(100000 + Math.random() * 900000).toString();
        }

        const updateQuery = { $set: updateFields };
        if (oldPhlebotomistId && String(oldPhlebotomistId) !== String(phlebotomistObjectId)) {
            updateQuery.$addToSet = { rejectedBy: oldPhlebotomistId };
        }

        const updatedBooking = await LabBooking.findByIdAndUpdate(
            booking._id,
            updateQuery,
            { new: true }
        );

        await Driver.findByIdAndUpdate(phlebotomistObjectId, { $set: { status: 'Busy' } });

        if (oldPhlebotomistId && String(oldPhlebotomistId) !== String(phlebotomistObjectId)) {
            const activeBookingsForOldDriver = await LabBooking.countDocuments({
                phlebotomistId: oldPhlebotomistId,
                status: { $in: ['Phlebotomist Assigned', 'Arrived', 'Sample Collected', 'Sample on the way to lab'] }
            });
            if (activeBookingsForOldDriver === 0) {
                await Driver.findByIdAndUpdate(oldPhlebotomistId, { $set: { status: 'Available' } });
            }
        }

        try {
            await sendPushNotification(
                phlebotomistObjectId,
                'driver',
                "New Lab Sample Collection Assigned!",
                `You have been assigned order #${updatedBooking.bookingId}. Tap to view details.`,
                { orderId: updatedBooking._id.toString(), bookingId: updatedBooking.bookingId, type: 'lab_collection_task' }
            );
        } catch (e) {}

        if (updatedBooking.userId) {
            try {
                await sendPushNotification(
                    updatedBooking.userId,
                    'user',
                    "Phlebotomist Assigned! 🩺",
                    `${driver.name} has been assigned for your lab order #${updatedBooking.bookingId}.`,
                    { orderId: updatedBooking._id.toString(), bookingId: updatedBooking.bookingId, type: 'phlebotomist_assigned' }
                );
            } catch (e) {}
        }

        res.status(200).json({
            success: true,
            message: "Phlebotomist assigned successfully",
            data: updatedBooking
        });
    } catch (error) {
        console.error("assignStaff Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Lab Provider updates test progress status ('Sample Delivered to Lab', 'Testing', 'Report Generated')
// @route   PATCH /provider/labs/update-progress/:orderId
// @access  Private (Lab / Clinic-Lab)
const updateProgressStatus = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { status } = req.body;
        const labId = req.user.id;

        const validStatuses = [
            'Sample on the way to lab',
            'Sample Delivered to Lab',
            'Sample Deposited',
            'Testing',
            'Report Generated',
            'Completed'
        ];

        if (!status || !validStatuses.includes(status)) {
            return res.status(400).json({ 
                success: false, 
                message: `Invalid status. Allowed values: ${validStatuses.join(', ')}` 
            });
        }

        const isObjectId = mongoose.Types.ObjectId.isValid(orderId);
        const query = {
            labId,
            ...(isObjectId ? { _id: orderId } : { bookingId: orderId })
        };

        const booking = await LabBooking.findOne(query).populate('userId', 'name phone fcmToken');
        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking not found or unauthorized." });
        }

        const sampleFields = extractLabBookingSampleFields(req.body || {}, booking);
        booking.nameOfTest = sampleFields.nameOfTest;
        booking.Vial = sampleFields.Vial;
        booking.sampleQuantity = sampleFields.sampleQuantity;
        booking.sampleDetails = sampleFields.sampleDetails;

        booking.status = status;
        if (status === 'Sample Delivered to Lab') {
            booking.sampleDeliveredToLabAt = new Date();
        }
        if (status === 'Report Generated' || status === 'Completed') {
            booking.reportIsReady = true;
            booking.reportReadyAt = booking.reportReadyAt || new Date();
        }
        await booking.save();

        const labName = req.user?.name || "Diagnostic Lab";

        if (booking.userId) {
            try {
                let title = `🔬 Lab Testing Update: ${booking.bookingId}`;
                let message = `Your sample status is now: ${status}`;

                if (status === 'Testing') {
                    title = `🧪 Testing in Progress: ${booking.bookingId}`;
                    message = `${labName} has started processing and analyzing your test samples.`;
                } else if (status === 'Report Generated') {
                    title = `📄 Report Ready: ${booking.bookingId}`;
                    message = `Diagnostic findings for ${booking.bookingId} have been recorded. Final report uploading shortly.`;
                }

                await sendPushNotification(
                    booking.userId._id,
                    'user',
                    title,
                    message,
                    {
                        type: 'LAB_PROGRESS_UPDATE',
                        serviceType: 'Lab',
                        bookingId: String(booking.bookingId),
                        status: String(status),
                        click_action: 'FLUTTER_NOTIFICATION_CLICK'
                    }
                );
            } catch (e) {
                console.error("Lab Progress Push Error:", e.message);
            }
        }

        res.status(200).json({ 
            success: true, 
            message: `Booking progress updated to '${status}'.`, 
            data: booking 
        });

    } catch (error) {
        console.error("Update Progress Status Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Mark Report Ready (Unified API for Standalone Lab & Clinic-Lab)
// @route   PATCH /provider/labs/report-ready/:orderId
// @access  Private (Lab )
const markReportReady = async (req, res) => {
    try {
        if (!['Lab', 'clinic-lab'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: "Access Denied: Only Lab or Clinic Lab accounts can update report ready status."
            });
        }

        const { orderId } = req.params;
        const body = req.body || {};

        if (!orderId) {
            return res.status(400).json({
                success: false,
                message: "orderId parameter is required."
            });
        }

        const resolved = await resolveLabOrderForAssignment(orderId, req.user);

        if (resolved.sourceType === 'UnpaidPrescription') {
            return res.status(400).json({
                success: false,
                message: `Prescription request #${resolved.prescRequest.requestId} is currently '${resolved.prescRequest.status}'. Patient payment must be completed first.`
            });
        }

        if (resolved.sourceType === 'NotFound' || resolved.sourceType === 'MissingConvertedBooking') {
            return res.status(404).json({
                success: false,
                message: "Lab order not found."
            });
        }

        const rawReady = body.reportIsReady !== undefined ? body.reportIsReady : true;
        const isReadyBool = rawReady === true || rawReady === 'true' || rawReady === 1 || rawReady === '1';
        const now = new Date();
        const labName = req.user?.name || "Diagnostic Lab";

        // --- CASE 1: Clinic-Lab Doctor Referral (Appointment.clinicLabReferral) ---
        if (resolved.sourceType === 'ClinicAppointmentReferral') {
            const appt = resolved.appointment;
            if (!appt.clinicLabReferral || appt.clinicLabReferral.status === 'None') {
                return res.status(400).json({
                    success: false,
                    message: "No lab referral request found on this appointment."
                });
            }

            if (
                appt.clinicLabReferral.acceptanceStatus === 'Rejected' ||
                appt.clinicLabReferral.status === 'Cancelled' ||
                ['Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'].includes(appt.status)
            ) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot update report status because appointment/referral is '${appt.clinicLabReferral.status}'.`
                });
            }

            const labObjectId = new mongoose.Types.ObjectId(req.user._id || req.user.id);
            appt.clinicLabReferral.labId = appt.clinicLabReferral.labId || labObjectId;
            appt.clinicLabReferral.acceptanceStatus = 'Accepted';
            appt.clinicLabReferral.respondedAt = appt.clinicLabReferral.respondedAt || now;

            if (isReadyBool) {
                appt.clinicLabReferral.status = 'Report-Ready';
                appt.clinicLabReferral.reportIsReady = true;
                appt.clinicLabReferral.reportReadyAt = appt.clinicLabReferral.reportReadyAt || now;
            } else {
                const fallbackStatus = ['Sent', 'Scheduled', 'Sample-Collected'].includes(body.status)
                    ? body.status
                    : 'Sample-Collected';
                appt.clinicLabReferral.status = fallbackStatus;
                appt.clinicLabReferral.reportIsReady = false;
                appt.clinicLabReferral.reportReadyAt = null;
            }

            if (body.notes !== undefined) {
                appt.clinicLabReferral.notes = String(body.notes).trim();
            }

            appt.markModified('clinicLabReferral');
            await appt.save();

            const notifyDoctorId = appt.clinicLabReferral.sentBy || appt.doctorId;

            if (isReadyBool) {
                Promise.allSettled([
                    appt.userId
                        ? sendPushNotification(
                            appt.userId,
                            'user',
                            "📄 Lab Report Ready!",
                            `Your lab test report for appointment #${appt.bookingId} is now ready.`,
                            {
                                appointmentId: String(appt._id),
                                bookingId: String(appt.bookingId || ''),
                                reportIsReady: "true",
                                status: "Report-Ready",
                                type: 'CLINIC_LAB_REPORT_READY'
                            }
                        )
                        : Promise.resolve(),
                    notifyDoctorId
                        ? sendPushNotification(
                            notifyDoctorId,
                            'doctor',
                            "Lab Report Ready",
                            `${labName} marked the lab report ready for patient #${appt.bookingId}.`,
                            {
                                appointmentId: String(appt._id),
                                bookingId: String(appt.bookingId || ''),
                                reportIsReady: "true",
                                status: "Report-Ready",
                                type: 'CLINIC_LAB_REPORT_READY'
                            }
                        )
                        : Promise.resolve()
                ]).catch(() => {});
            }

            return res.status(200).json({
                success: true,
                message: isReadyBool
                    ? `Report marked as ready ('Report-Ready') for #${appt.bookingId}.`
                    : `Report ready status reverted to '${appt.clinicLabReferral.status}' for #${appt.bookingId}.`,
                role: req.user.role,
                status: appt.clinicLabReferral.status,
                reportIsReady: appt.clinicLabReferral.reportIsReady,
                reportReadyAt: appt.clinicLabReferral.reportReadyAt,
                data: appt
            });
        }

        // --- CASE 2: Standard / Prescription LabBooking ---
        const booking = resolved.booking;

        if (['Cancelled', 'No-Show'].includes(booking.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot mark report ready because order #${booking.bookingId} is '${booking.status}'.`
            });
        }

        if (isReadyBool) {
            booking.status = booking.status === 'Completed' ? 'Completed' : 'Report Generated';
            booking.reportIsReady = true;
            booking.reportReadyAt = booking.reportReadyAt || now;
        } else {
            const fallbackStatus = ['Testing', 'Sample Delivered to Lab', 'Sample Deposited'].includes(body.status)
                ? body.status
                : 'Testing';
            booking.status = fallbackStatus;
            booking.reportIsReady = false;
            booking.reportReadyAt = null;
        }

        if (body.reportFile && typeof body.reportFile === 'string' && body.reportFile.trim() !== '') {
            booking.reportFile = body.reportFile.trim();
        }

        await booking.save();

        if (isReadyBool && booking.userId) {
            try {
                await sendPushNotification(
                    booking.userId,
                    'user',
                    `📄 Lab Report Ready: ${booking.bookingId}`,
                    `${labName} has marked your diagnostic report for order #${booking.bookingId} as ready.`,
                    {
                        type: 'LAB_REPORT_READY',
                        serviceType: 'Lab',
                        bookingId: String(booking.bookingId),
                        orderId: String(booking._id),
                        reportIsReady: "true",
                        status: String(booking.status),
                        click_action: 'FLUTTER_NOTIFICATION_CLICK'
                    }
                );
            } catch (e) {
                console.error("Mark Report Ready Push Error:", e.message);
            }
        }

        return res.status(200).json({
            success: true,
            message: isReadyBool
                ? `Report marked as ready ('${booking.status}') for #${booking.bookingId}.`
                : `Report ready status reverted to '${booking.status}' for #${booking.bookingId}.`,
            role: req.user.role,
            status: booking.status,
            reportIsReady: booking.reportIsReady,
            reportReadyAt: booking.reportReadyAt,
            data: booking
        });
    } catch (error) {
        console.error("markReportReady Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Upload Diagnostic Report PDF for Specific Patient (Multi-Patient Safe)
// @route   POST /provider/labs/upload-report/:orderId
// @access  Private (Lab / clinic-lab)
const uploadReport = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { patientId } = req.body;

        if (!req.file && (!req.files || req.files.length === 0)) {
            return res.status(400).json({ success: false, message: "Please upload a valid report PDF/image file." });
        }

        const uploadedFilePath = req.file ? req.file.path.replace(/\\/g, "/") : req.files[0].path.replace(/\\/g, "/");

        const resolved = await resolveLabOrderForAssignment(orderId, req.user);
        if (resolved.sourceType === 'NotFound' || resolved.sourceType === 'MissingConvertedBooking') {
            return res.status(404).json({ success: false, message: "Lab booking not found or unauthorized." });
        }
        if (resolved.sourceType === 'UnpaidPrescription') {
            return res.status(400).json({
                success: false,
                message: `Prescription request #${resolved.prescRequest.requestId} is currently '${resolved.prescRequest.status}'.`
            });
        }

        const now = new Date();

        if (resolved.sourceType === 'ClinicAppointmentReferral') {
            const appt = resolved.appointment;
            const { normalizedPatient, resolvedPatientKey } = resolveReportPatient(appt, patientId);
            const targetPatientId = patientId ? String(patientId).trim() : resolvedPatientKey;
            const targetPatientName = normalizedPatient?.name || "Patient";

            if (!Array.isArray(appt.clinicLabReferral.patientReports)) {
                appt.clinicLabReferral.patientReports = [];
            }

            const idx = appt.clinicLabReferral.patientReports.findIndex(pr => String(pr.patientId) === targetPatientId);
            if (idx > -1) {
                appt.clinicLabReferral.patientReports[idx].reportFile = uploadedFilePath;
                appt.clinicLabReferral.patientReports[idx].patientName = targetPatientName;
            } else {
                appt.clinicLabReferral.patientReports.push({
                    patientId: targetPatientId,
                    patientName: targetPatientName,
                    reportFile: uploadedFilePath
                });
            }

            appt.clinicLabReferral.labId = appt.clinicLabReferral.labId || new mongoose.Types.ObjectId(req.user.id);
            appt.clinicLabReferral.reportFile = uploadedFilePath;
            appt.clinicLabReferral.status = 'Report-Ready';
            appt.clinicLabReferral.reportIsReady = true;
            appt.clinicLabReferral.reportReadyAt = appt.clinicLabReferral.reportReadyAt || now;

            if (!appt.clinicalSummary) appt.clinicalSummary = {};
            const prevReports = Array.isArray(appt.clinicalSummary.uploadedReports) ? appt.clinicalSummary.uploadedReports : [];
            appt.clinicalSummary.uploadedReports = Array.from(new Set([...prevReports, uploadedFilePath]));

            appt.markModified('clinicLabReferral');
            await appt.save();

            const notifyDoctorId = appt.clinicLabReferral.sentBy || appt.doctorId;
            Promise.allSettled([
                appt.userId
                    ? sendPushNotification(appt.userId, 'user', "🎉 Diagnostic Reports Ready!", `Lab report for appointment #${appt.bookingId} is uploaded and ready.`, { appointmentId: String(appt._id), type: 'CLINIC_LAB_REPORT_READY' })
                    : Promise.resolve(),
                notifyDoctorId
                    ? sendPushNotification(notifyDoctorId, 'doctor', "Lab Report Ready", `Lab report for patient #${appt.bookingId} has been uploaded.`, { appointmentId: String(appt._id), type: 'CLINIC_LAB_REPORT_READY' })
                    : Promise.resolve()
            ]).catch(() => {});

            return res.status(200).json({
                success: true,
                message: `Report for ${targetPatientName} uploaded successfully.`,
                bookingStatus: appt.clinicLabReferral.status,
                reportIsReady: true,
                reportReadyAt: appt.clinicLabReferral.reportReadyAt,
                patientReports: appt.clinicLabReferral.patientReports,
                data: appt
            });
        }

        const booking = resolved.booking;
        const { normalizedPatient, resolvedPatientKey } = resolveReportPatient(booking, patientId);
        const targetPatientId = patientId ? String(patientId).trim() : resolvedPatientKey;

        const patientIndex = booking.patients.findIndex(
            p => String(p.patientId) === targetPatientId || String(p._id) === targetPatientId
        );
        let targetPatientName = normalizedPatient?.name || "Patient";

        if (patientIndex > -1) {
            booking.patients[patientIndex].medicalReport = uploadedFilePath;
            targetPatientName = booking.patients[patientIndex].name;
        }

        if (!Array.isArray(booking.patientReports)) {
            booking.patientReports = [];
        }

        const reportEntryIndex = booking.patientReports.findIndex(pr => String(pr.patientId) === targetPatientId);
        if (reportEntryIndex > -1) {
            booking.patientReports[reportEntryIndex].reportFile = uploadedFilePath;
            booking.patientReports[reportEntryIndex].patientName = targetPatientName;
        } else {
            booking.patientReports.push({
                patientId: targetPatientId,
                patientName: targetPatientName,
                reportFile: uploadedFilePath
            });
        }

        booking.reportFile = uploadedFilePath;

        const totalPatientsCount = booking.patients.length;
        const reportsCount = booking.patientReports.length;

        booking.status = reportsCount >= totalPatientsCount ? 'Completed' : 'Report Generated';
        booking.reportIsReady = true;
        booking.reportReadyAt = booking.reportReadyAt || now;

        await booking.save();

        if (booking.userId) {
            try {
                const isAllDone = booking.status === 'Completed';
                await sendPushNotification(
                    booking.userId,
                    'user',
                    isAllDone ? "🎉 Diagnostic Reports Ready!" : "📄 New Test Report Uploaded",
                    isAllDone 
                        ? `All test reports for Booking #${booking.bookingId} have been uploaded and finalized.`
                        : `Report for ${targetPatientName} has been uploaded. Other reports are in progress.`,
                    { bookingId: booking._id.toString(), type: 'lab_report_uploaded' }
                );
            } catch (e) {}
        }

        return res.status(200).json({
            success: true,
            message: `Report for ${targetPatientName} uploaded successfully. (${reportsCount}/${totalPatientsCount} completed)`,
            bookingStatus: booking.status,
            reportIsReady: booking.reportIsReady,
            reportReadyAt: booking.reportReadyAt,
            patientReports: booking.patientReports,
            data: booking
        });

    } catch (error) {
        console.error("Upload Lab Report Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Helper 1: Resolve LabBooking by MongoDB _id OR bookingId (ORD-...)
const findLabBookingByOrderId = async (orderId, labId = null, populateLab = false) => {
    const cleanId = String(orderId || '').trim();
    if (!cleanId) return null;

    const query = isStrictObjectId(cleanId)
        ? { $or: [{ _id: new mongoose.Types.ObjectId(cleanId) }, { bookingId: cleanId }] }
        : { bookingId: cleanId };

    if (labId && isStrictObjectId(String(labId))) {
        query.labId = new mongoose.Types.ObjectId(String(labId));
    }

    let q = LabBooking.findOne(query);
    if (populateLab) {
        q = q.populate('labId');
    }
    return q;
};

// Helper 2: Resolve Target Patient & Gender Safely (Works for both LabBooking & Clinic Appointment)
const resolveReportPatient = (doc, patientId = null, fallbackUser = null) => {
    const patients = Array.isArray(doc?.patients) ? doc.patients : [];
    let targetPatient = null;

    if (patientId && patients.length > 0) {
        const cleanPid = String(patientId).trim();
        targetPatient = patients.find((p) =>
            (p.patientId && String(p.patientId) === cleanPid) ||
            (p._id && String(p._id) === cleanPid) ||
            (cleanPid.toLowerCase() === 'self' && (p.isMainUser || String(p.relation || '').toLowerCase() === 'self'))
        ) || null;
    }

    if (!targetPatient && patients.length > 0) {
        targetPatient = patients[0];
    }

    const rawGender = targetPatient?.gender || fallbackUser?.gender || '';
    let detectedGender = 'Both';
    if (rawGender) {
        const g = String(rawGender).trim().toLowerCase();
        if (g === 'male' || g === 'm') detectedGender = 'Male';
        else if (g === 'female' || g === 'f') detectedGender = 'Female';
    }

    const resolvedPatientKey = targetPatient?.patientId
        ? String(targetPatient.patientId)
        : ((targetPatient?.isMainUser || String(targetPatient?.relation || '').toLowerCase() === 'self')
            ? 'Self'
            : (targetPatient?._id ? String(targetPatient._id) : 'Self'));

    let resolvedName = targetPatient?.name || targetPatient?.patientName || fallbackUser?.name || "Patient";
    if (
        (resolvedName.toLowerCase().includes('myself') || resolvedName.toLowerCase() === 'self') &&
        fallbackUser?.name
    ) {
        resolvedName = fallbackUser.name;
    }

    const normalizedPatient = targetPatient ? {
        patientId: resolvedPatientKey,
        name: resolvedName,
        age: targetPatient.age || targetPatient.patientAge || fallbackUser?.age || 30,
        gender: targetPatient.gender || fallbackUser?.gender || "Both",
        relation: targetPatient.relation || "Self"
    } : null;

    return { targetPatient, normalizedPatient, detectedGender, resolvedPatientKey };
};

// Helper 3: Evaluate NORMAL / ATTENTION Status & Flag for Numeric Parameters
const evaluateParameterAbnormalStatus = (value, minRef, maxRef, type = 'numeric') => {
    if (type === 'text' || value === undefined || value === null || String(value).trim() === '') {
        return { status: 'N/A', flag: '', isAbnormal: false };
    }

    const numVal = parseFloat(String(value).trim());
    const minVal = minRef !== undefined && minRef !== null && String(minRef).trim() !== '' ? parseFloat(String(minRef).trim()) : NaN;
    const maxVal = maxRef !== undefined && maxRef !== null && String(maxRef).trim() !== '' ? parseFloat(String(maxRef).trim()) : NaN;

    if (Number.isNaN(numVal) || (Number.isNaN(minVal) && Number.isNaN(maxVal))) {
        return { status: 'N/A', flag: '', isAbnormal: false };
    }

    if (!Number.isNaN(minVal) && numVal < minVal) {
        return { status: 'ATTENTION', flag: 'Low', isAbnormal: true };
    }
    if (!Number.isNaN(maxVal) && numVal > maxVal) {
        return { status: 'ATTENTION', flag: 'High', isAbnormal: true };
    }
    return { status: 'NORMAL', flag: 'Normal', isAbnormal: false };
};


// 7. GET REPORT TEMPLATES (Strict Test List with Optional Gender Filter)
// endpoint: GET /provider/labs/report-templates?testNames=CBC,LFT&gender=Female
const getReportTemplates = async (req, res) => {
    try {
        const { testNames, gender } = req.query;
        const labId = req.user?.id || req.user?._id;

        if (!testNames) {
            return res.status(400).json({ 
                success: false, 
                message: "Query parameter 'testNames' (comma-separated list) is required." 
            });
        }

        const requestedList = testNames.split(',').map(name => name.trim()).filter(Boolean);
        const targetGender = gender || 'Both';

        const nameRegexes = requestedList.map(
            n => new RegExp(`^${n.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&')}$`, 'i')
        );

        const query = {
            testName: { $in: [...requestedList, ...nameRegexes] },
            $or: [
                { gender: targetGender },
                { gender: 'Both' },
                { gender: { $exists: false } },
                { gender: null }
            ]
        };

        const templates = await MasterReportTemplate.find(query).lean();

        const rankGender = (g) => {
            if (!g) return 0;
            if (g === 'Both') return 1;
            return 2;
        };
        templates.sort((a, b) => rankGender(a.gender) - rankGender(b.gender));

        // Fetch Lab's custom parameters (if Lab added any extra sub-fields under this test)
        const labTests = labId ? await LabTest.find({
            labId,
            testName: { $in: [...requestedList, ...nameRegexes] }
        }).select('testName customParameters').lean() : [];

        const customParamMap = {};
        labTests.forEach(lt => {
            if (Array.isArray(lt.customParameters) && lt.customParameters.length > 0) {
                customParamMap[lt.testName.trim().toLowerCase()] = lt.customParameters;
            }
        });

        const formattedTemplates = {};
        templates.forEach(t => {
            const baseParams = Array.isArray(t.parameters) ? [...t.parameters] : [];
            const customParams = customParamMap[t.testName.trim().toLowerCase()] || [];
            const existingNames = new Set(baseParams.map(p => String(p.name || '').trim().toLowerCase()));

            customParams.forEach(cp => {
                if (cp?.name && !existingNames.has(cp.name.trim().toLowerCase())) {
                    baseParams.push({ ...cp, isCustom: true });
                }
            });

            formattedTemplates[t.testName] = {
                genderApplied: t.gender || 'Both',
                interpretation: baseParams?.[0]?.interpretation || "",
                parameters: baseParams
            };
        });

        // If a test only exists in LabTest with customParameters (no MasterReportTemplate)
        labTests.forEach(lt => {
            const alreadyMatched = Object.keys(formattedTemplates).some(
                k => k.trim().toLowerCase() === lt.testName.trim().toLowerCase()
            );
            if (!alreadyMatched && Array.isArray(lt.customParameters) && lt.customParameters.length > 0) {
                formattedTemplates[lt.testName] = {
                    genderApplied: 'Both',
                    interpretation: lt.customParameters?.[0]?.interpretation || "",
                    parameters: lt.customParameters.map(cp => ({ ...cp, isCustom: true }))
                };
            }
        });

        res.json({ 
            success: true, 
            count: Object.keys(formattedTemplates).length, 
            genderRequested: targetGender,
            data: formattedTemplates 
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// 8. GET REPORT TEMPLATES FOR DROPDOWN (Gender-Aware Display with Limit 50)
// endpoint: GET /provider/labs/report-templates/dropdown?search=...
const getReportTemplatesDropdown = async (req, res) => {
    try {
        const { search } = req.query;

        let query = {};
        if (search && String(search).trim() !== '') {
            query.testName = { $regex: String(search).trim(), $options: 'i' };
        }

        const templates = await MasterReportTemplate.find(query)
            .select('testName gender')
            .sort({ testName: 1, gender: 1 })
            .limit(50)
            .lean();

        const formattedDropdown = templates.map(t => {
            const resolvedGender = t.gender || 'Both';
            return {
                _id: t._id,
                testName: t.testName,
                gender: resolvedGender,
                displayName: resolvedGender !== 'Both'
                    ? `${t.testName} (${resolvedGender})`
                    : t.testName
            };
        });

        res.json({ 
            success: true, 
            count: formattedDropdown.length, 
            data: formattedDropdown 
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// 7. GET REPORT DATA (Frontend PDF rendering data engine with mainCategory / Department metadata)
// endpoint: GET /provider/labs/get-report-data/:orderId?patientId=...
const getReportData = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { patientId } = req.query;
        const labId = req.user?.id || req.user?._id;

        const resolved = await resolveLabOrderForAssignment(orderId, req.user);
        if (resolved.sourceType === 'NotFound' || resolved.sourceType === 'MissingConvertedBooking') {
            return res.status(404).json({ success: false, message: "Booking not found." });
        }
        if (resolved.sourceType === 'UnpaidPrescription') {
            return res.status(400).json({
                success: false,
                message: `Prescription request #${resolved.prescRequest.requestId} is currently '${resolved.prescRequest.status}'.`
            });
        }

        const isClinicReferral = resolved.sourceType === 'ClinicAppointmentReferral';
        let doc = null;
        let labDoc = null;
        let fallbackUser = null;

        if (isClinicReferral) {
            doc = await Appointment.findById(resolved.appointment._id)
                .populate('userId', 'name phone gender age')
                .populate('doctorId', 'name speciality')
                .populate('clinicLabReferral.sentBy', 'name speciality')
                .lean();
            fallbackUser = doc?.userId || null;
            const targetLabId = doc?.clinicLabReferral?.labId || labId;
            labDoc = await Lab.findById(targetLabId).lean();
        } else {
            doc = await LabBooking.findById(resolved.booking._id)
                .populate('labId')
                .lean();
            labDoc = doc?.labId || await Lab.findById(labId).lean();
        }

        if (!doc) {
            return res.status(404).json({ success: false, message: "Booking not found." });
        }

        const { normalizedPatient, resolvedPatientKey } = resolveReportPatient(doc, patientId, fallbackUser);

        // 1. Fetch specific draft values partitioned by patientId
        const testResultsSource = isClinicReferral ? doc.clinicLabReferral?.testResults : doc.testResults;
        let testResults = null;
        if (testResultsSource && typeof testResultsSource === 'object') {
            if (patientId && testResultsSource[patientId] !== undefined) {
                testResults = testResultsSource[patientId];
            } else if (testResultsSource[resolvedPatientKey] !== undefined) {
                testResults = testResultsSource[resolvedPatientKey];
            } else if (testResultsSource['Self'] !== undefined) {
                testResults = testResultsSource['Self'];
            } else if (testResultsSource['default'] !== undefined) {
                testResults = testResultsSource['default'];
            } else {
                const keys = Object.keys(testResultsSource);
                testResults = keys.length > 0 ? testResultsSource[keys[0]] : null;
            }
        }

        // 2. Normalize draftList and compute Department + NORMAL/ATTENTION + Health Score
        let draftList = [];
        if (Array.isArray(testResults)) {
            draftList = testResults;
        } else if (testResults && Array.isArray(testResults.values)) {
            draftList = testResults.values;
        } else if (testResults && typeof testResults === 'object') {
            draftList = Object.entries(testResults).map(([tName, val]) => ({
                testName: tName,
                parameters: Array.isArray(val) ? val : (Array.isArray(val?.parameters) ? val.parameters : [])
            }));
        }

        let evaluatedCount = 0;
        let normalCount = 0;
        const keyParametersSummary = [];

        if (draftList.length > 0) {
            const testNamesInReport = draftList.map(t => t.testName).filter(Boolean);

            const masterTests = testNamesInReport.length > 0 ? await MasterLabTest.find({
                testName: { $in: testNamesInReport }
            }).select('testName mainCategory category sampleType').lean() : [];

            const catMap = {};
            masterTests.forEach(mt => {
                catMap[mt.testName] = {
                    mainCategory: mt.mainCategory || 'Pathology',
                    category: mt.category || 'General',
                    sampleType: mt.sampleType || 'Blood'
                };
            });

            draftList.forEach(group => {
                const tName = group.testName || "Diagnostic Test";
                group.mainCategory = group.mainCategory || catMap[tName]?.mainCategory || 'Pathology';
                group.department = group.department || `Department of ${group.mainCategory}`;
                group.category = group.category || catMap[tName]?.category || 'General';
                group.sampleType = group.sampleType || catMap[tName]?.sampleType || 'Blood';

                if (Array.isArray(group.parameters)) {
                    group.parameters = group.parameters.map(param => {
                        const evalResult = evaluateParameterAbnormalStatus(
                            param.value,
                            param.minRef,
                            param.maxRef,
                            param.type || 'numeric'
                        );

                        if (evalResult.status !== 'N/A') {
                            evaluatedCount += 1;
                            if (!evalResult.isAbnormal) normalCount += 1;
                        }

                        keyParametersSummary.push({
                            testName: tName,
                            parameterName: param.name,
                            value: param.value ?? "",
                            unit: param.unit || "",
                            minRef: param.minRef || "",
                            maxRef: param.maxRef || "",
                            status: evalResult.status,
                            flag: evalResult.flag,
                            isAbnormal: evalResult.isAbnormal
                        });

                        return {
                            ...param,
                            status: evalResult.status,
                            flag: evalResult.flag,
                            isAbnormal: evalResult.isAbnormal
                        };
                    });
                }
            });
        }

        const healthScore = evaluatedCount > 0 ? Math.round((normalCount / evaluatedCount) * 100) : null;

        // 3. Collection Type & Address String Builder
        const isHome = isClinicReferral
            ? doc.clinicLabReferral?.collectionType === 'homeCollection'
            : doc.collectionType === 'Home Collection';

        const displayCollectionType = isHome ? 'Home Collection' : 'Visit Lab';
        let reportCollectionAddress = "Walk-In (Visit Lab)";

        if (isHome) {
            const addr = isClinicReferral
                ? (doc.clinicLabReferral?.collectionAddress || doc.address)
                : doc.address;
            if (addr && (addr.houseNo || addr.sector || addr.city || addr.fullAddress)) {
                reportCollectionAddress = addr.fullAddress || [
                    addr.houseNo,
                    addr.sector,
                    addr.landmark,
                    addr.city,
                    addr.state,
                    addr.pincode ? `- ${addr.pincode}` : ''
                ]
                .filter(part => part && String(part).trim() !== '')
                .join(', ')
                .replace(', -', ' -');
            } else {
                reportCollectionAddress = "Home Collection (Address Details Missing)";
            }
        }

        const sampleMeta = isClinicReferral ? (doc.clinicLabReferral || {}) : doc;
        const resolvedSampleType = draftList[0]?.sampleType || (sampleMeta.Vial ? `Blood (${sampleMeta.Vial})` : 'Blood');
        const resolvedReferredBy = isClinicReferral
            ? (doc.clinicLabReferral?.sentBy?.name || doc.doctorId?.name || 'Clinic Doctor')
            : (doc.bookingType === 'Prescription-Based' ? 'Doctor Prescription' : 'Self');

        const formattedPatients = (doc.patients || []).map(p => ({
            _id: p._id,
            patientId: p.patientId || ((p.isMainUser || String(p.relation || '').toLowerCase() === 'self') ? 'Self' : String(p._id)),
            name: p.name || p.patientName || fallbackUser?.name || "Patient",
            age: p.age || p.patientAge || 30,
            gender: p.gender || "Both",
            relation: p.relation || "Self",
            medicalReport: p.medicalReport || null
        }));

        res.json({
            success: true,
            data: {
                bookingId: doc.bookingId,
                appointmentId: doc._id,
                appointmentDate: doc.appointmentDate,
                barcode: doc.barcode || doc.bookingId,
                collectionType: displayCollectionType,
                collectionAddress: reportCollectionAddress,
                referredBy: resolvedReferredBy,
                sampleType: resolvedSampleType,
                nameOfTest: sampleMeta.nameOfTest || "",
                Vial: sampleMeta.Vial || "",
                sampleQuantity: sampleMeta.sampleQuantity || "",
                sampleDetails: sampleMeta.sampleDetails || [],
                sampleCollectedOn: isClinicReferral ? (sampleMeta.sampleCollectedAt || null) : (doc.collectedAt || null),
                sampleReceivedOn: isClinicReferral ? (sampleMeta.sampleCollectedAt || null) : (doc.sampleDeliveredToLabAt || doc.depositedAt || null),
                reportGeneratedOn: sampleMeta.reportReadyAt || new Date(),
                reportIsReady: isClinicReferral
                    ? Boolean(sampleMeta.reportIsReady || sampleMeta.status === 'Report-Ready')
                    : Boolean(doc.reportIsReady || doc.status === 'Report Generated' || doc.status === 'Completed'),
                labName: labDoc?.name || "HealthKangaroo Labs",
                labAddress: `${labDoc?.city || ''}, ${labDoc?.state || ''}`,
                labProfileImage: labDoc?.profileImage || null,
                nablNumber: labDoc?.documents?.nablNumber || "",
                signatureImage: labDoc?.signatureImage || null,
                healthScore,
                keyParametersSummary,
                currentPatient: normalizedPatient,
                patients: formattedPatients,
                testResults: draftList.length > 0 ? draftList : testResults
            }
        });
    } catch (error) {
        console.error("getReportData Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};


// @desc    Upload Compiled Client-Side Smart Report PDF (Multi-Patient Safe)
// @route   POST /provider/labs/upload-client-pdf/:orderId
// @access  Private (Lab / clinic-lab)
const uploadClientGeneratedPDF = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { patientId } = req.body;

        if (!req.file) {
            return res.status(400).json({ success: false, message: "PDF reportFile is required." });
        }

        const cleanPdfPath = req.file.path.replace(/\\/g, "/");

        const resolved = await resolveLabOrderForAssignment(orderId, req.user);
        if (resolved.sourceType === 'NotFound' || resolved.sourceType === 'MissingConvertedBooking') {
            return res.status(404).json({ success: false, message: "Booking record not found or unauthorized." });
        }
        if (resolved.sourceType === 'UnpaidPrescription') {
            return res.status(400).json({
                success: false,
                message: `Prescription request #${resolved.prescRequest.requestId} is currently '${resolved.prescRequest.status}'.`
            });
        }

        const now = new Date();

        if (resolved.sourceType === 'ClinicAppointmentReferral') {
            const appt = resolved.appointment;
            const { normalizedPatient, resolvedPatientKey } = resolveReportPatient(appt, patientId);
            const targetPatientId = patientId ? String(patientId).trim() : resolvedPatientKey;
            const targetPatientName = normalizedPatient?.name || "Patient";

            if (!Array.isArray(appt.clinicLabReferral.patientReports)) {
                appt.clinicLabReferral.patientReports = [];
            }

            const idx = appt.clinicLabReferral.patientReports.findIndex(pr => String(pr.patientId) === targetPatientId);
            if (idx > -1) {
                appt.clinicLabReferral.patientReports[idx].reportFile = cleanPdfPath;
                appt.clinicLabReferral.patientReports[idx].patientName = targetPatientName;
            } else {
                appt.clinicLabReferral.patientReports.push({
                    patientId: targetPatientId,
                    patientName: targetPatientName,
                    reportFile: cleanPdfPath
                });
            }

            appt.clinicLabReferral.labId = appt.clinicLabReferral.labId || new mongoose.Types.ObjectId(req.user.id);
            appt.clinicLabReferral.reportFile = cleanPdfPath;
            appt.clinicLabReferral.status = 'Report-Ready';
            appt.clinicLabReferral.reportIsReady = true;
            appt.clinicLabReferral.reportReadyAt = appt.clinicLabReferral.reportReadyAt || now;

            if (!appt.clinicalSummary) appt.clinicalSummary = {};
            const prevReports = Array.isArray(appt.clinicalSummary.uploadedReports) ? appt.clinicalSummary.uploadedReports : [];
            appt.clinicalSummary.uploadedReports = Array.from(new Set([...prevReports, cleanPdfPath]));

            appt.markModified('clinicLabReferral');
            await appt.save();

            const notifyDoctorId = appt.clinicLabReferral.sentBy || appt.doctorId;
            Promise.allSettled([
                appt.userId
                    ? sendPushNotification(appt.userId, 'user', "📄 Smart Report Compiled!", `Diagnostic Smart Report for ${targetPatientName} has been compiled and is ready to view.`, { appointmentId: String(appt._id), type: 'CLINIC_LAB_REPORT_READY' })
                    : Promise.resolve(),
                notifyDoctorId
                    ? sendPushNotification(notifyDoctorId, 'doctor', "Smart Report Ready", `Diagnostic Smart Report for ${targetPatientName} (#${appt.bookingId}) is ready.`, { appointmentId: String(appt._id), type: 'CLINIC_LAB_REPORT_READY' })
                    : Promise.resolve()
            ]).catch(() => {});

            return res.status(200).json({
                success: true,
                message: `Smart Report for ${targetPatientName} compiled successfully!`,
                reportUrl: cleanPdfPath,
                bookingStatus: appt.clinicLabReferral.status,
                reportIsReady: true,
                reportReadyAt: appt.clinicLabReferral.reportReadyAt,
                patientReports: appt.clinicLabReferral.patientReports
            });
        }

        const booking = resolved.booking;
        const { normalizedPatient, resolvedPatientKey } = resolveReportPatient(booking, patientId);
        const targetPatientId = patientId ? String(patientId).trim() : resolvedPatientKey;

        const patientIndex = booking.patients.findIndex(
            p => String(p.patientId) === targetPatientId || String(p._id) === targetPatientId
        );
        let targetPatientName = normalizedPatient?.name || "Patient";

        if (patientIndex > -1) {
            booking.patients[patientIndex].medicalReport = cleanPdfPath;
            targetPatientName = booking.patients[patientIndex].name;
        }

        if (!Array.isArray(booking.patientReports)) {
            booking.patientReports = [];
        }

        const reportEntryIndex = booking.patientReports.findIndex(pr => String(pr.patientId) === targetPatientId);
        if (reportEntryIndex > -1) {
            booking.patientReports[reportEntryIndex].reportFile = cleanPdfPath;
            booking.patientReports[reportEntryIndex].patientName = targetPatientName;
        } else {
            booking.patientReports.push({
                patientId: targetPatientId,
                patientName: targetPatientName,
                reportFile: cleanPdfPath
            });
        }

        booking.reportFile = cleanPdfPath;

        const totalPatientsCount = booking.patients.length;
        const reportsCount = booking.patientReports.length;

        booking.status = reportsCount >= totalPatientsCount ? 'Completed' : 'Report Generated';
        booking.reportIsReady = true;
        booking.reportReadyAt = booking.reportReadyAt || now;

        await booking.save();

        if (booking.userId) {
            try {
                await sendPushNotification(
                    booking.userId,
                    'user',
                    "📄 Smart Report Compiled!",
                    `Diagnostic Smart Report for ${targetPatientName} has been compiled and is ready to view.`,
                    { bookingId: booking._id.toString(), type: 'lab_report_uploaded' }
                );
            } catch (e) {}
        }

        return res.status(200).json({
            success: true,
            message: `Smart Report for ${targetPatientName} compiled successfully!`,
            reportUrl: cleanPdfPath,
            bookingStatus: booking.status,
            reportIsReady: booking.reportIsReady,
            reportReadyAt: booking.reportReadyAt,
            patientReports: booking.patientReports
        });

    } catch (error) {
        console.error("Upload Client PDF Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};



// 10. AUTO-RESOLVE TEMPLATES FOR SPECIFIC BOOKING (With Gender & Category/Department Binding)
// endpoint: GET /provider/labs/report-templates/booking/:orderId?patientId=...
const getReportTemplatesForBooking = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { patientId } = req.query;
        const labId = req.user?.id || req.user?._id;

        const resolved = await resolveLabOrderForAssignment(orderId, req.user);

        if (resolved.sourceType === 'UnpaidPrescription') {
            return res.status(400).json({
                success: false,
                message: `Prescription request #${resolved.prescRequest.requestId} is currently '${resolved.prescRequest.status}'. Patient payment must be completed first.`
            });
        }

        if (resolved.sourceType === 'NotFound' || resolved.sourceType === 'MissingConvertedBooking') {
            return res.status(404).json({ success: false, message: "Booking not found." });
        }

        let doc = null;
        let allBookedNames = [];
        let effectiveLabId = labId;

        if (resolved.sourceType === 'ClinicAppointmentReferral') {
            doc = resolved.appointment;
            effectiveLabId = doc.clinicLabReferral?.labId || labId;

            const refTests = Array.isArray(doc.clinicLabReferral?.tests) ? doc.clinicLabReferral.tests : [];
            const pkgIds = refTests.map(t => t.packageId).filter(Boolean);
            const labPackages = pkgIds.length > 0
                ? await LabPackage.find({ _id: { $in: pkgIds } })
                    .populate({ path: 'tests', model: 'MasterLabTest', select: 'testName' })
                    .lean()
                : [];

            const pkgTestNames = [];
            labPackages.forEach(p => {
                if (Array.isArray(p.tests)) {
                    p.tests.forEach(nt => { if (nt?.testName) pkgTestNames.push(nt.testName); });
                }
            });

            const directNames = refTests
                .filter(t => t.isTicked !== false && t.isAvailable !== false)
                .map(t => t.name || t.nameOfTest)
                .filter(Boolean);

            allBookedNames = Array.from(new Set([...directNames, ...pkgTestNames]));
        } else {
            doc = await LabBooking.findById(resolved.booking._id)
                .populate({
                    path: 'items.packages.packageId',
                    populate: {
                        path: 'tests',
                        model: 'MasterLabTest',
                        select: 'testName mainCategory category sampleType parameters'
                    }
                })
                .populate({
                    path: 'items.tests.testId',
                    select: 'testName masterTestId mainCategory sampleType customParameters'
                });

            effectiveLabId = doc.labId || labId;

            const testNames = (doc.items?.tests || [])
                .map(t => t.name || t.nameOfTest || t.testId?.testName)
                .filter(Boolean);

            const packageTestNames = [];
            if (doc.items?.packages) {
                doc.items.packages.forEach(p => {
                    if (p.packageId && Array.isArray(p.packageId.tests)) {
                        p.packageId.tests.forEach(nt => {
                            if (nt?.testName) packageTestNames.push(nt.testName);
                        });
                    }
                });
            }

            allBookedNames = Array.from(new Set([...testNames, ...packageTestNames]));
        }

        const { detectedGender } = resolveReportPatient(doc, patientId);

        if (allBookedNames.length === 0) {
            return res.json({
                success: true,
                count: 0,
                detectedPatientGender: detectedGender,
                data: {}
            });
        }

        const regexQueries = allBookedNames.map(name => {
            const cleanName = name.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&').trim();
            const words = cleanName.split(/\s+/).filter(w => w.length >= 2);
            if (words.length === 0) return new RegExp(cleanName, 'i');
            return new RegExp(words.join('.*'), 'i');
        });

        const masterTests = await MasterLabTest.find({
            $or: [
                { testName: { $in: allBookedNames } },
                { testName: { $in: regexQueries } }
            ]
        }).select('testName mainCategory category sampleType parameters pretestPreparation').lean();

        const masterCategoryMap = {};
        masterTests.forEach(mt => {
            masterCategoryMap[mt.testName] = {
                mainCategory: mt.mainCategory || 'Pathology',
                category: mt.category || 'General',
                sampleType: mt.sampleType || 'Blood',
                parameters: Array.isArray(mt.parameters) ? mt.parameters : [],
                pretestPreparation: mt.pretestPreparation || ""
            };
        });

        const templates = await MasterReportTemplate.find({
            $and: [
                {
                    $or: [
                        { testName: { $in: allBookedNames } },
                        { testName: { $in: regexQueries } }
                    ]
                },
                {
                    $or: [
                        { gender: detectedGender },
                        { gender: 'Both' },
                        { gender: { $exists: false } },
                        { gender: null }
                    ]
                }
            ]
        }).lean();

        const rankGender = (g) => {
            if (!g) return 0;
            if (g === 'Both') return 1;
            return 2;
        };
        templates.sort((a, b) => rankGender(a.gender) - rankGender(b.gender));

        const customLabTests = await LabTest.find({
            labId: effectiveLabId,
            $or: [
                { testName: { $in: allBookedNames } },
                { testName: { $in: regexQueries } }
            ]
        }).select('testName mainCategory sampleType customParameters').lean();

        const customParamMap = {};
        customLabTests.forEach(lt => {
            if (lt.testName && Array.isArray(lt.customParameters) && lt.customParameters.length > 0) {
                customParamMap[lt.testName.trim().toLowerCase()] = lt.customParameters;
            }
        });

        const formattedTemplates = {};

        templates.forEach(t => {
            const meta = masterCategoryMap[t.testName] || {
                mainCategory: 'Pathology',
                category: 'General',
                sampleType: 'Blood'
            };

            const baseParams = Array.isArray(t.parameters) ? [...t.parameters] : [];
            const customParams = customParamMap[t.testName.trim().toLowerCase()] || [];
            const existingNames = new Set(baseParams.map(p => String(p.name || '').trim().toLowerCase()));

            customParams.forEach(cp => {
                if (cp?.name && !existingNames.has(cp.name.trim().toLowerCase())) {
                    baseParams.push({ ...cp, isCustom: true });
                }
            });

            formattedTemplates[t.testName] = {
                mainCategory: meta.mainCategory,
                category: meta.category,
                sampleType: meta.sampleType,
                genderApplied: t.gender || 'Both',
                interpretation: baseParams?.[0]?.interpretation || "",
                parameters: baseParams
            };
        });

        allBookedNames.forEach(bookedName => {
            const lowerBooked = bookedName.trim().toLowerCase();
            const alreadyPresent = Object.keys(formattedTemplates).some(
                k => k.trim().toLowerCase() === lowerBooked ||
                     k.trim().toLowerCase().includes(lowerBooked) ||
                     lowerBooked.includes(k.trim().toLowerCase())
            );

            if (!alreadyPresent) {
                const customParams = customParamMap[lowerBooked] || [];
                const masterMatch = masterTests.find(mt => mt.testName.trim().toLowerCase() === lowerBooked);

                if (customParams.length > 0 || (masterMatch && masterMatch.parameters?.length > 0)) {
                    const fallbackParams = (masterMatch?.parameters || []).map(pName => ({
                        name: pName,
                        unit: "",
                        minRef: "",
                        maxRef: "",
                        type: "numeric",
                        method: "N/A",
                        machine: "Automated Analyzer",
                        interpretation: ""
                    }));

                    const existingNames = new Set(fallbackParams.map(p => p.name.trim().toLowerCase()));
                    customParams.forEach(cp => {
                        if (cp?.name && !existingNames.has(cp.name.trim().toLowerCase())) {
                            fallbackParams.push({ ...cp, isCustom: true });
                        }
                    });

                    formattedTemplates[bookedName] = {
                        mainCategory: masterMatch?.mainCategory || 'Pathology',
                        category: masterMatch?.category || 'General',
                        sampleType: masterMatch?.sampleType || 'Blood',
                        genderApplied: detectedGender,
                        interpretation: fallbackParams?.[0]?.interpretation || "",
                        parameters: fallbackParams
                    };
                }
            }
        });

        res.json({ 
            success: true, 
            count: Object.keys(formattedTemplates).length, 
            detectedPatientGender: detectedGender,
            data: formattedTemplates 
        });
    } catch (error) {
        console.error("getReportTemplatesForBooking Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Lab Technician saves observed test values draft in LIMS console
// @route   POST /provider/labs/save-draft/:orderId
// @access  Private (Lab and Clinic Lab Referral)
const saveDraftResults = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { testValues, patientId, saveCustomToLabTest = false } = req.body;
        const labId = req.user.id;

        if (testValues === undefined || testValues === null) {
            return res.status(400).json({ success: false, message: "testValues payload is required." });
        }

        const resolved = await resolveLabOrderForAssignment(orderId, req.user);

        if (resolved.sourceType === 'UnpaidPrescription') {
            return res.status(400).json({
                success: false,
                message: `Prescription request #${resolved.prescRequest.requestId} is currently '${resolved.prescRequest.status}'. Patient payment must be completed first.`
            });
        }

        if (resolved.sourceType === 'NotFound' || resolved.sourceType === 'MissingConvertedBooking') {
            return res.status(404).json({ success: false, message: "Booking record not found or unauthorized." });
        }

        let targetPatientKey = 'Self';
        let currentStatus = '';

        if (resolved.sourceType === 'ClinicAppointmentReferral') {
            const appt = resolved.appointment;
            if (
                appt.clinicLabReferral?.acceptanceStatus === 'Rejected' ||
                appt.clinicLabReferral?.status === 'Cancelled' ||
                ['Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'].includes(appt.status)
            ) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot enter test results because referral/appointment is '${appt.clinicLabReferral?.status || appt.status}'.`
                });
            }

            if (!appt.clinicLabReferral.testResults || typeof appt.clinicLabReferral.testResults !== 'object') {
                appt.clinicLabReferral.testResults = {};
            }

            const { resolvedPatientKey } = resolveReportPatient(appt, patientId);
            targetPatientKey = (patientId && String(patientId).trim() !== '')
                ? String(patientId).trim()
                : resolvedPatientKey;

            appt.clinicLabReferral.labId = appt.clinicLabReferral.labId || new mongoose.Types.ObjectId(labId);
            appt.clinicLabReferral.acceptanceStatus = 'Accepted';
            appt.clinicLabReferral.respondedAt = appt.clinicLabReferral.respondedAt || new Date();
            appt.clinicLabReferral.testResults[targetPatientKey] = testValues;
            appt.markModified('clinicLabReferral');
            await appt.save();

            currentStatus = appt.clinicLabReferral.status;
        } else {
            const booking = resolved.booking;
            const allowedDraftStatuses = [
                'Sample Collected',
                'Sample Delivered to Lab',
                'Sample Deposited',
                'Testing',
                'Report Generated',
                'Completed'
            ];

            if (['Sample Collected', 'Sample Delivered to Lab', 'Sample Deposited'].includes(booking.status)) {
                booking.status = 'Testing';
            } else if (!allowedDraftStatuses.includes(booking.status)) {
                return res.status(400).json({ 
                    success: false, 
                    message: `Cannot enter test results. Sample must be collected or delivered to lab first (Current Status: '${booking.status}').` 
                });
            }

            if (!booking.testResults || typeof booking.testResults !== 'object') {
                booking.testResults = {};
            }

            const { resolvedPatientKey } = resolveReportPatient(booking, patientId);
            targetPatientKey = (patientId && String(patientId).trim() !== '')
                ? String(patientId).trim()
                : resolvedPatientKey;

            booking.testResults[targetPatientKey] = testValues;
            booking.markModified('testResults');
            await booking.save();

            currentStatus = booking.status;
        }

        // Optional: Persist custom sub-parameters added by Lab to LabTest.customParameters for future bookings
        if (saveCustomToLabTest === true || saveCustomToLabTest === 'true') {
            const draftList = Array.isArray(testValues)
                ? testValues
                : (Array.isArray(testValues?.values) ? testValues.values : []);

            for (const group of draftList) {
                if (!group || !group.testName || !Array.isArray(group.parameters)) continue;
                const customRows = group.parameters.filter(p => p && p.isCustom && p.name);
                if (customRows.length === 0) continue;

                const labTestDoc = await LabTest.findOne({
                    labId,
                    testName: new RegExp(`^${String(group.testName).replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&').trim()}$`, 'i')
                });

                if (labTestDoc) {
                    if (!Array.isArray(labTestDoc.customParameters)) labTestDoc.customParameters = [];
                    customRows.forEach(cp => {
                        const exists = labTestDoc.customParameters.some(
                            existing => existing.name.trim().toLowerCase() === String(cp.name).trim().toLowerCase()
                        );
                        if (!exists) {
                            labTestDoc.customParameters.push({
                                name: String(cp.name).trim(),
                                unit: String(cp.unit || "").trim(),
                                minRef: String(cp.minRef || "").trim(),
                                maxRef: String(cp.maxRef || "").trim(),
                                type: cp.type === 'text' ? 'text' : 'numeric',
                                method: String(cp.method || "N/A").trim(),
                                machine: String(cp.machine || "Automated Analyzer").trim(),
                                interpretation: String(cp.interpretation || "").trim(),
                                isCustom: true
                            });
                        }
                    });
                    await labTestDoc.save();
                }
            }
        }

        res.status(200).json({
            success: true,
            message: "Test results draft saved successfully in LIMS.",
            status: currentStatus,
            patientId: targetPatientKey,
            data: testValues
        });
    } catch (error) {
        console.error("Save Draft Results Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// 5. FETCH SAVED DRAFT RESULTS (Partitioned by Patient ID)
// endpoint: GET /provider/labs/get-draft/:orderId?patientId=...
const getDraftResults = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { patientId } = req.query;

        const resolved = await resolveLabOrderForAssignment(orderId, req.user);
        if (resolved.sourceType === 'NotFound' || resolved.sourceType === 'MissingConvertedBooking') {
            return res.status(404).json({ success: false, message: "Booking not found." });
        }
        if (resolved.sourceType === 'UnpaidPrescription') {
            return res.status(400).json({
                success: false,
                message: `Prescription request #${resolved.prescRequest.requestId} is currently '${resolved.prescRequest.status}'.`
            });
        }

        const doc = resolved.sourceType === 'ClinicAppointmentReferral' ? resolved.appointment : resolved.booking;
        const { resolvedPatientKey } = resolveReportPatient(doc, patientId);

        const testResultsMap = (resolved.sourceType === 'ClinicAppointmentReferral'
            ? doc.clinicLabReferral?.testResults
            : doc.testResults) || {};

        let rawDraft = null;
        if (patientId && testResultsMap[patientId] !== undefined) {
            rawDraft = testResultsMap[patientId];
        } else if (testResultsMap[resolvedPatientKey] !== undefined) {
            rawDraft = testResultsMap[resolvedPatientKey];
        } else if (testResultsMap['Self'] !== undefined) {
            rawDraft = testResultsMap['Self'];
        } else if (testResultsMap['default'] !== undefined) {
            rawDraft = testResultsMap['default'];
        } else {
            const keys = Object.keys(testResultsMap);
            rawDraft = keys.length > 0 ? testResultsMap[keys[0]] : null;
        }

        let draftValues = null;
        let genderApplied = 'Both';

        if (rawDraft) {
            if (Array.isArray(rawDraft)) {
                draftValues = rawDraft;
            } else if (rawDraft.values) {
                draftValues = rawDraft.values;
                genderApplied = rawDraft.genderApplied || 'Both';
            } else if (typeof rawDraft === 'object') {
                draftValues = rawDraft;
            }
        }

        res.json({ 
            success: true, 
            patientId: patientId || resolvedPatientKey,
            genderApplied,
            data: draftValues || null 
        });
    } catch (error) {
        console.error("getDraftResults Error:", error.message);
        res.status(500).json({ success: false, message: error.message });
    }
};

// GET LAB ORDER HISTORY (Completed & Cancelled Bookings)
// Endpoint: GET /provider/labs/order-history
const getLabOrderHistory = async (req, res) => {
    try {
        const labId = req.user.id;
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20; // Default limit 20 entries per page
        const skip = (page - 1) * limit;
        
        const { search, status, startDate, endDate } = req.query;

        // Base query: Sirf completed ya cancelled orders fetch karne ke liye
        let query = { 
            labId, 
            status: { $in: ['Completed', 'Cancelled'] } 
        };

        // Specific status filter (Completed ya Cancelled me se koi ek)
        if (status && ['Completed', 'Cancelled'].includes(status)) {
            query.status = status;
        }

        // Dynamic Keyword Search (Booking ID, Custom Order ID ya Patient Name ke upar)
        if (search) {
            query.$or = [
                { bookingId: { $regex: search, $options: 'i' } },
                { 'patients.name': { $regex: search, $options: 'i' } }
            ];
        }

        // Optional Date Range filtering (Auditing/Earnings checks ke liye)
        if (startDate && endDate) {
            const start = moment(startDate).startOf('day').toDate();
            const end = moment(endDate).endOf('day').toDate();
            query.createdAt = {
                $gte: start,
                $lte: end
            };
        }

        // Parallel count and find operations for performance optimization
        const [orders, total] = await Promise.all([
            LabBooking.find(query)
                .populate('userId', 'name phone email')
                .populate('phlebotomistId', 'name phone status')
                .populate({
                    path: 'items.packages.packageId',
                    select: 'packageName tests',
                    populate: {
                        path: 'tests',
                        model: 'MasterLabTest',
                        select: 'testName'
                    }
                })
                .sort({ createdAt: -1 }) // Latest orders first
                .skip(skip)
                .limit(limit)
                .lean(),
            LabBooking.countDocuments(query)
        ]);

        res.json({
            success: true,
            total,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            limit,
            data: orders
        });

    } catch (error) {
        console.error("Error in getLabOrderHistory:", error.message);
        res.status(500).json({ success: false, message: error.message });
    }
};



/////////////////////////////////////////////////////////////////
////////////////////// AI SCAN PRESCRIPTION ////////////////////
////////////////////////////////////////////////////////////////

// HELPER: Enriches requestedTests with Master details & current Lab's catalog price/availability
const enrichPrescriptionRequests = async (requestsList, labId) => {
    const isArray = Array.isArray(requestsList);
    const docs = isArray ? requestsList : [requestsList];

    const masterIds = [];
    for (const doc of docs) {
        if (Array.isArray(doc?.requestedTests)) {
            for (const rt of doc.requestedTests) {
                if (rt.masterId && mongoose.isValidObjectId(rt.masterId)) {
                    masterIds.push(new mongoose.Types.ObjectId(rt.masterId));
                }
            }
        }
    }

    // Fetch Master & Lab Inventory records in parallel
    const [masterTests, masterPackages, labTests, labPackages] = await Promise.all([
        masterIds.length > 0
            ? MasterLabTest.find({ _id: { $in: masterIds } })
                .select('testName testCode mainCategory category sampleType pretestPreparation standardMRP')
                .lean()
            : [],
        masterIds.length > 0
            ? MasterLabPackage.find({ _id: { $in: masterIds } })
                .select('packageName mainCategory category sampleTypes reportTime standardMRP')
                .lean()
            : [],
        LabTest.find({ labId, isActive: true })
            .select('_id masterTestId testName mainCategory sampleType reportTime amount discountPercent discountPrice')
            .lean(),
        LabPackage.find({ labId, isActive: true })
            .select('_id masterPackageId packageName mainCategory sampleTypes reportTime mrp discountPercent offerPrice')
            .lean()
    ]);

    const masterTestMap = new Map(masterTests.map(t => [String(t._id), t]));
    const masterPkgMap = new Map(masterPackages.map(p => [String(p._id), p]));

    const labTestByMasterMap = new Map();
    const labTestByNameMap = new Map();
    labTests.forEach(lt => {
        if (lt.masterTestId) labTestByMasterMap.set(String(lt.masterTestId), lt);
        labTestByMasterMap.set(String(lt._id), lt);
        if (lt.testName) labTestByNameMap.set(lt.testName.trim().toLowerCase(), lt);
    });

    const labPkgByMasterMap = new Map();
    const labPkgByNameMap = new Map();
    labPackages.forEach(lp => {
        if (lp.masterPackageId) labPkgByMasterMap.set(String(lp.masterPackageId), lp);
        labPkgByMasterMap.set(String(lp._id), lp);
        if (lp.packageName) labPkgByNameMap.set(lp.packageName.trim().toLowerCase(), lp);
    });

    const enrichedDocs = docs.map(doc => {
        const enrichedTests = (doc.requestedTests || []).map(rt => {
            const mId = rt.masterId ? String(rt.masterId) : null;
            const lowerName = (rt.name || '').trim().toLowerCase();

            const masterTest = mId ? masterTestMap.get(mId) : null;
            const masterPkg = mId ? masterPkgMap.get(mId) : null;

            const labTest = (mId && labTestByMasterMap.get(mId)) || labTestByNameMap.get(lowerName) || null;
            const labPkg = (mId && labPkgByMasterMap.get(mId)) || labPkgByNameMap.get(lowerName) || null;

            const isPkg = rt.productType === 'LabPackage' || Boolean(masterPkg || labPkg);
            const inLabInventory = Boolean(labTest || labPkg);

            const labSellingPrice = isPkg
                ? (labPkg?.offerPrice ?? labPkg?.mrp ?? null)
                : (labTest?.discountPrice ?? labTest?.amount ?? null);

            const mrp = isPkg
                ? (labPkg?.mrp ?? masterPkg?.standardMRP ?? rt.price ?? 0)
                : (labTest?.amount ?? masterTest?.standardMRP ?? rt.price ?? 0);

            const effectivePrice = Number(
                labSellingPrice !== null
                    ? labSellingPrice
                    : (rt.price && rt.price > 0 ? rt.price : mrp)
            );

            return {
                _id: rt._id,
                masterId: rt.masterId || null,
                productType: rt.productType || (isPkg ? 'LabPackage' : 'Manual'),
                name: rt.name || labTest?.testName || labPkg?.packageName || masterTest?.testName || masterPkg?.packageName || "Diagnostic Test",
                price: effectivePrice,
                mrp: Number(mrp) || 0,
                labPrice: labSellingPrice !== null ? Number(labSellingPrice) : null,
                inLabInventory,
                labTestId: labTest?._id || null,
                labPackageId: labPkg?._id || null,
                testCode: masterTest?.testCode || null,
                mainCategory: labTest?.mainCategory || labPkg?.mainCategory || masterTest?.mainCategory || masterPkg?.mainCategory || null,
                sampleType: labTest?.sampleType || masterTest?.sampleType || (labPkg?.sampleTypes?.[0] || masterPkg?.sampleTypes?.[0]) || null,
                reportTime: labTest?.reportTime || labPkg?.reportTime || masterPkg?.reportTime || null,
                pretestPreparation: masterTest?.pretestPreparation || null
            };
        });

        return {
            ...doc,
            requestedTests: enrichedTests,
            requestedTestsCount: enrichedTests.length,
            tests: enrichedTests // Alias so frontend works whether it reads 'requestedTests' or 'tests'
        };
    });

    return isArray ? enrichedDocs : enrichedDocs[0];
};

// 1. GET PENDING REQUESTS FOR LAB (Dashboard View)
// @route   GET /provider/labs/prescription-request/list
// @access  Private (Lab / clinic-lab)
const getProviderLabPrescriptionRequests = async (req, res) => {
    try {
        // Guard: Ensure token belongs to a Lab / clinic-lab account (not Pharmacy/Food)
        if (!['Lab', 'clinic-lab'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: `Access Denied: This token belongs to '${req.user.role}'. Please login with a Lab account.`
            });
        }

        const labId = new mongoose.Types.ObjectId(req.user._id || req.user.id);
        const { status } = req.query;

        const query = { labId };
        if (status && status !== 'All') {
            query.status = status;
        }

        const requests = await LabPrescriptionRequest.find(query)
            .populate('userId', 'name phone email')
            .sort({ createdAt: -1 })
            .lean();

        const enrichedRequests = await enrichPrescriptionRequests(requests, labId);

        res.json({
            success: true,
            labId: String(labId), // 👈 Shows which Lab ID this token belongs to
            count: enrichedRequests.length,
            data: enrichedRequests
        });
    } catch (error) {
        console.error("getProviderLabPrescriptionRequests Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// 2. GET SINGLE REQUEST DETAILS (Supports LabPrescriptionRequest ID + LabBooking ID + Driver Details)
// @route   GET /provider/labs/prescription-request/details/:requestId
// @access  Private (Lab Provider)
const getProviderLabPrescriptionRequestDetails = async (req, res) => {
    try {
        const { requestId } = req.params;
        const labId = req.user.id;

        const cleanId = String(requestId).trim();
        const isObjectId = mongoose.Types.ObjectId.isValid(cleanId);
        const query = {
            labId,
            ...(isObjectId ? { $or: [{ _id: cleanId }, { requestId: cleanId }] } : { requestId: cleanId })
        };

        let request = await LabPrescriptionRequest.findOne(query)
            .populate('userId', 'name phone email gender age')
            .lean();

        let preMatchedBooking = null;

        // 🚨 FALLBACK: Agar URL me LabBooking._id ya bookingId (ORD-RX-...) pass kiya gaya ho
        if (!request) {
            preMatchedBooking = await LabBooking.findOne({
                labId,
                bookingType: 'Prescription-Based',
                ...(isObjectId ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] } : { bookingId: cleanId })
            })
                .populate('phlebotomistId', 'name phone alternateNumber username profilePic vehicleNumber vehicleType status isOnline location')
                .lean();

            if (preMatchedBooking) {
                request = await LabPrescriptionRequest.findOne({
                    labId,
                    userId: preMatchedBooking.userId,
                    appointmentDate: preMatchedBooking.appointmentDate,
                    appointmentTime: preMatchedBooking.appointmentTime,
                    createdAt: { $lte: preMatchedBooking.createdAt }
                })
                    .populate('userId', 'name phone email gender age')
                    .sort({ createdAt: -1 })
                    .lean();

                if (!request) {
                    request = await LabPrescriptionRequest.findOne({
                        labId,
                        userId: preMatchedBooking.userId,
                        createdAt: { $lte: preMatchedBooking.createdAt }
                    })
                        .populate('userId', 'name phone email gender age')
                        .sort({ createdAt: -1 })
                        .lean();
                }
            }
        }

        if (!request) {
            return res.status(404).json({
                success: false,
                message: "Request details not found for this Lab. Please verify requestId and Lab login token."
            });
        }

        // 1. Enrich requestedTests with Master & Lab Inventory info
        const enrichedRequest = await enrichPrescriptionRequests(request, labId);

        // 2. Fetch linked LabBooking + Assigned Driver/Phlebotomist details
        let convertedBooking = null;
        let driverDetails = null;
        let bookingDoc = preMatchedBooking;

        if (!bookingDoc && (request.status === 'Paid' || request.status === 'Pending Payment')) {
            const targetUserId = request.userId?._id || request.userId;

            bookingDoc = await LabBooking.findOne({
                userId: targetUserId,
                labId,
                bookingType: 'Prescription-Based',
                appointmentDate: request.appointmentDate,
                appointmentTime: request.appointmentTime,
                createdAt: { $gte: request.createdAt }
            })
                .populate('phlebotomistId', 'name phone alternateNumber username profilePic vehicleNumber vehicleType status isOnline location')
                .sort({ createdAt: -1 })
                .lean();

            if (!bookingDoc) {
                bookingDoc = await LabBooking.findOne({
                    userId: targetUserId,
                    labId,
                    bookingType: 'Prescription-Based',
                    createdAt: { $gte: request.createdAt }
                })
                    .populate('phlebotomistId', 'name phone alternateNumber username profilePic vehicleNumber vehicleType status isOnline location')
                    .sort({ createdAt: -1 })
                    .lean();
            }
        }

        if (bookingDoc) {
            if (bookingDoc.phlebotomistId) {
                driverDetails = {
                    _id: bookingDoc.phlebotomistId._id,
                    name: bookingDoc.phlebotomistId.name,
                    phone: bookingDoc.phlebotomistId.phone,
                    alternateNumber: bookingDoc.phlebotomistId.alternateNumber || null,
                    username: bookingDoc.phlebotomistId.username || null,
                    profilePic: bookingDoc.phlebotomistId.profilePic || null,
                    vehicleNumber: bookingDoc.phlebotomistId.vehicleNumber || null,
                    vehicleType: bookingDoc.phlebotomistId.vehicleType || null,
                    status: bookingDoc.phlebotomistId.status || null,
                    isOnline: bookingDoc.phlebotomistId.isOnline ?? true,
                    location: bookingDoc.phlebotomistId.location || { lat: 0, lng: 0 }
                };
            }

            convertedBooking = {
                _id: bookingDoc._id,
                bookingId: bookingDoc.bookingId,
                status: bookingDoc.status,
                paymentMethod: bookingDoc.paymentMethod,
                paymentStatus: bookingDoc.paymentStatus,
                pickupOtp: bookingDoc.tracking?.otp || null,
                reportFile: bookingDoc.reportFile || null,
                patientReports: bookingDoc.patientReports || [],
                timestamps: {
                    startedAt: bookingDoc.startedAt || null,
                    arrivedAt: bookingDoc.arrivedAt || null,
                    collectedAt: bookingDoc.collectedAt || null,
                    sampleTransitStartedAt: bookingDoc.sampleTransitStartedAt || null,
                    sampleDeliveredToLabAt: bookingDoc.sampleDeliveredToLabAt || null,
                    depositedAt: bookingDoc.depositedAt || null
                }
            };
        }

        res.json({
            success: true,
            data: {
                ...enrichedRequest,
                isDriverAssigned: Boolean(driverDetails),
                driver: driverDetails,
                phlebotomist: driverDetails,
                convertedBooking
            }
        });
    } catch (error) {
        console.error("getProviderLabPrescriptionRequestDetails Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// 3. START PRESCRIPTION REVIEW (Locks status to 'Reviewing')
// @route   POST /provider/labs/prescription-request/start-review/:requestId
const startLabPrescriptionReview = async (req, res) => {
    try {
        const { requestId } = req.params;
        const labId = req.user.id;

        const cleanId = String(requestId).trim();
        const isObjectId = mongoose.Types.ObjectId.isValid(cleanId);
        const query = {
            labId,
            ...(isObjectId ? { $or: [{ _id: cleanId }, { requestId: cleanId }] } : { requestId: cleanId })
        };

        const request = await LabPrescriptionRequest.findOne(query).populate('userId', 'name phone email gender age');
        if (!request) {
            return res.status(404).json({ success: false, message: "Request not found" });
        }

        if (request.status === 'Pending Review') {
            request.status = 'Reviewing';
            await request.save();
        }

        const enrichedRequest = await enrichPrescriptionRequests(request.toObject(), labId);

        res.json({
            success: true,
            message: "Prescription review started successfully",
            data: enrichedRequest
        });
    } catch (error) {
        console.error("startLabPrescriptionReview Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Lab generates verified bill for prescription (Supports both custom requestId and MongoDB _id)
// @route   POST /provider/labs/prescription-request/review/:requestId
// @access  Private (Lab Provider)
const submitLabReviewBill = async (req, res) => {
    try {
        const { requestId } = req.params;
        const labId = req.user.id;
        const { items, deliveryCharge } = req.body;

        if (!requestId || String(requestId).trim() === "") {
            return res.status(400).json({
                success: false,
                message: "Prescription requestId parameter is required in URL."
            });
        }

        const cleanRequestId = String(requestId).trim();
        const isObjectId = mongoose.isValidObjectId(cleanRequestId);

        const requestQuery = {
            labId,
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(cleanRequestId) }] : []),
                { requestId: cleanRequestId }
            ]
        };

        const request = await LabPrescriptionRequest.findOne(requestQuery);
        if (!request) {
            return res.status(404).json({
                success: false,
                message: `Prescription request '${cleanRequestId}' not found or you are not authorized to bill it.`
            });
        }

        if (request.status === 'Paid') {
            return res.status(400).json({
                success: false,
                message: "Cannot generate bill. This lab prescription request has already been paid."
            });
        }

        if (['Rejected', 'Cancelled', 'Expired'].includes(request.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot generate bill. Current status is already '${request.status}'.`
            });
        }

        const rawItems = items || req.body.tests || req.body.requestedTests;
        let parsedItems = [];
        if (typeof rawItems === 'string') {
            try { parsedItems = JSON.parse(rawItems); } catch (e) { parsedItems = []; }
        } else if (Array.isArray(rawItems)) {
            parsedItems = rawItems;
        }

        if (!parsedItems || parsedItems.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Please provide valid test items in 'items' array with at least one test."
            });
        }

        let itemTotal = 0;
        const verifiedItems = [];

        for (const item of parsedItems) {
            const qty = Number(item.quantity || 1);
            let price = Number(item.pricePerUnit ?? item.price ?? 0);
            let mrp = Number(item.mrp ?? item.amount ?? price);
            const itemName = String(item.name || item.testName || item.packageName || "Diagnostic Test").trim();

            // Auto-lookup Lab's price if price was omitted or 0
            if (!price || price <= 0) {
                const candidateId = item.testId || item.packageId || item.masterId || item.id;
                if (candidateId && mongoose.isValidObjectId(candidateId)) {
                    const labT = await LabTest.findOne({
                        labId,
                        $or: [{ _id: candidateId }, { masterTestId: candidateId }]
                    }).select('discountPrice amount').lean();

                    if (labT) {
                        price = Number(labT.discountPrice ?? labT.amount ?? 0);
                        mrp = Number(labT.amount ?? price);
                    } else {
                        const labP = await LabPackage.findOne({
                            labId,
                            $or: [{ _id: candidateId }, { masterPackageId: candidateId }]
                        }).select('offerPrice mrp').lean();
                        if (labP) {
                            price = Number(labP.offerPrice ?? labP.mrp ?? 0);
                            mrp = Number(labP.mrp ?? price);
                        }
                    }
                }
            }

            const subtotal = price * qty;
            itemTotal += subtotal;

            verifiedItems.push({
                name: itemName,
                mrp: mrp || price,
                pricePerUnit: price,
                quantity: qty,
                totalPrice: subtotal
            });
        }

        const totalAmount = itemTotal + Number(deliveryCharge || 0);

        request.verifiedBill = {
            items: verifiedItems,
            itemTotal,
            deliveryCharge: Number(deliveryCharge || 0),
            totalAmount: Math.round(totalAmount)
        };
        request.status = 'Bill Generated';
        await request.save();

        const labName = req.user?.name || "Diagnostic Lab";
        const testNames = verifiedItems.map(i => i.name).slice(0, 3).join(', ');
        const testsSummary = verifiedItems.length > 3 ? `${testNames} +${verifiedItems.length - 3} more` : testNames;

        if (request.userId) {
            try {
                await sendPushNotification(
                    request.userId,
                    'user',
                    `🧾 Lab Quotation Ready: ₹${Math.round(totalAmount)} (${labName})`,
                    `${labName} has generated your lab tests bill #${request.requestId} for [${testsSummary}]. Total bill is ₹${Math.round(totalAmount)}. Tap to review & pay.`,
                    {
                        type: 'PRESCRIPTION_BILL_GENERATED',
                        serviceType: 'Lab',
                        requestId: String(request.requestId),
                        id: String(request._id),
                        totalAmount: String(Math.round(totalAmount)),
                        vendorName: String(labName),
                        itemCount: String(verifiedItems.length),
                        itemsSummary: String(testsSummary),
                        paymentRoute: '/lab/prescription-bill',
                        click_action: 'FLUTTER_NOTIFICATION_CLICK'
                    }
                );
            } catch (notifErr) {
                console.error("Lab Bill Notification Error:", notifErr.message);
            }
        }

        const enrichedRequest = await enrichPrescriptionRequests(request.toObject(), labId);

        res.status(200).json({
            success: true,
            message: "Lab bill generated successfully and notification dispatched to patient.",
            data: enrichedRequest
        });

    } catch (error) {
        console.error("submitLabReviewBill Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Reject Lab Prescription Request by Vendor (Instantly frees the locked time slot and alerts patient)
// @route   POST /provider/labs/prescription-request/reject/:requestId
// @access  Private (Lab Provider)
const rejectLabPrescriptionRequest = async (req, res) => {
    try {
        const { requestId } = req.params;
        const { reason } = req.body;
        const labId = req.user.id;

        if (!requestId) {
            return res.status(400).json({ success: false, message: "requestId parameter is required." });
        }

        const cleanId = String(requestId).trim();
        const isObjectId = mongoose.isValidObjectId(cleanId);
        const query = {
            labId,
            ...(isObjectId ? { $or: [{ _id: cleanId }, { requestId: cleanId }] } : { requestId: cleanId })
        };

        const request = await LabPrescriptionRequest.findOne(query);
        if (!request) {
            return res.status(404).json({ success: false, message: "Prescription inquiry record not found or unauthorized access." });
        }

        if (request.status === 'Paid') {
            return res.status(400).json({
                success: false,
                message: "Cannot reject. This prescription has already been paid and converted into a confirmed lab booking."
            });
        }

        if (request.status === 'Rejected') {
            return res.status(400).json({
                success: false,
                message: "This prescription request has already been marked as Rejected."
            });
        }

        request.status = 'Rejected';
        request.rejectReason = reason ? String(reason).trim() : "Prescription verification check failed / Reagents out of stock.";
        await request.save();

        if (request.userId) {
            try {
                await sendPushNotification(
                    request.userId,
                    'user',
                    "❌ Lab Prescription Request Rejected",
                    `Your prescription inquiry #${request.requestId} was rejected by the lab. Reason: "${request.rejectReason}". Please select another lab.`,
                    { requestId: request.requestId, type: 'lab_prescription_rejected' }
                );
            } catch (notifErr) {
                console.error("Patient Notification Error:", notifErr.message);
            }
        }

        const enrichedRequest = await enrichPrescriptionRequests(request.toObject(), labId);

        res.status(200).json({
            success: true,
            message: "Prescription request has been rejected successfully. The booked time slot is now released and free for other users.",
            requestId: request.requestId,
            rejectReason: request.rejectReason,
            data: enrichedRequest
        });

    } catch (error) {
        console.error("Reject Lab Prescription Request Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// 1. GET ALL ELIGIBLE PHLEBOTOMISTS FOR DROPDOWN / LIST
// Endpoint: GET /provider/labs/available-phlebotomists
const getAvailablePhlebotomists = async (req, res) => {

    try {

        const labId = req.user.id;
 
        // Sirf un drivers ko fetch karein jo is Lab ke under registered hain aur Offline nahi hain

        const phlebotomists = await Driver.find({

            vendorId: labId,

            vendorType: 'Lab',

            status: { $ne: 'Offline' } // Jo log offline hain unhe assign nahi kiya ja sakta

        }).select('name phone status profilePic');
 
        res.json({ 

            success: true, 

            count: phlebotomists.length, 

            data: phlebotomists 

        });

    } catch (error) {

        res.status(500).json({ success: false, message: error.message });

    }

};

// 3. RE-ASSIGN PHLEBOTOMIST (Supports BOTH Lab & Clinic-Lab + _id / ORD-RX-... / HK-LREQ-...)
// @route   PATCH /provider/labs/reassign-staff/:orderId
// @access  Private (Lab / clinic-lab)
const reassignDriverStaff = async (req, res) => {
    try {
        if (!['Lab', 'clinic-lab'].includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: `Access Denied: Only Lab or Clinic Lab accounts can reassign phlebotomists.`
            });
        }

        const { orderId } = req.params;
        const targetNewPhlebotomistId = req.body.newPhlebotomistId || req.body.phlebotomistId || req.body.driverId;
        const labObjectId = new mongoose.Types.ObjectId(req.user._id || req.user.id);

        if (!targetNewPhlebotomistId || !isStrictObjectId(String(targetNewPhlebotomistId))) {
            return res.status(400).json({
                success: false,
                message: "Valid New Phlebotomist ID is required for re-assignment."
            });
        }

        const newDriverObjectId = new mongoose.Types.ObjectId(String(targetNewPhlebotomistId).trim());

        // Resolve order safely without ObjectId CastError
        const resolved = await resolveLabOrderForAssignment(orderId, req.user);

        if (resolved.sourceType === 'UnpaidPrescription') {
            return res.status(400).json({
                success: false,
                message: `Prescription request #${resolved.prescRequest.requestId} is currently '${resolved.prescRequest.status}'. Payment must be completed first.`
            });
        }

        if (resolved.sourceType === 'NotFound' || resolved.sourceType === 'MissingConvertedBooking') {
            return res.status(404).json({ success: false, message: "Booking not found." });
        }

        // Verify new driver (Lab OR Clinic-Lab scope)
        const allowedVendorIds = [labObjectId];
        if (req.user.clinicId && isStrictObjectId(String(req.user.clinicId))) {
            allowedVendorIds.push(new mongoose.Types.ObjectId(String(req.user.clinicId)));
        }

        const newDriver = await Driver.findOne({
            _id: newDriverObjectId,
            vendorId: { $in: allowedVendorIds },
            vendorType: 'Lab'
        });

        if (!newDriver) {
            return res.status(404).json({ success: false, message: "New phlebotomist not found or unauthorized." });
        }

        if (newDriver.status === 'Offline' || newDriver.isActive === false) {
            return res.status(400).json({ success: false, message: "New phlebotomist is offline." });
        }

        // Clinic Appointment Referral Reassign
        if (resolved.sourceType === 'ClinicAppointmentReferral') {
            const appt = resolved.appointment;
            const oldDriverId = appt.clinicLabReferral?.phlebotomistId;

            if (oldDriverId && String(oldDriverId) === String(newDriverObjectId)) {
                return res.status(400).json({ success: false, message: "This phlebotomist is already assigned to this booking." });
            }

            appt.clinicLabReferral.phlebotomistId = newDriverObjectId;
            if (!appt.clinicLabReferral.homeCollectionTracking) appt.clinicLabReferral.homeCollectionTracking = {};
            appt.clinicLabReferral.homeCollectionTracking.status = 'Assigned';
            appt.clinicLabReferral.homeCollectionTracking.assignedAt = new Date();
            appt.clinicLabReferral.homeCollectionTracking.startedAt = null;
            appt.clinicLabReferral.homeCollectionTracking.arrivedAt = null;
            appt.clinicLabReferral.homeCollectionTracking.collectedAt = null;

            await appt.save();
            await Driver.findByIdAndUpdate(newDriverObjectId, { $set: { status: 'Busy' } });

            if (oldDriverId) {
                const activeOld = await LabBooking.countDocuments({
                    phlebotomistId: oldDriverId,
                    status: { $in: ['Phlebotomist Assigned', 'Arrived', 'Sample Collected', 'Sample on the way to lab'] }
                });
                if (activeOld === 0) {
                    await Driver.findByIdAndUpdate(oldDriverId, { $set: { status: 'Available' } });
                }
            }

            return res.json({
                success: true,
                message: "Phlebotomist re-assigned successfully.",
                data: appt
            });
        }

        // Standard / Prescription LabBooking Reassign
        const booking = resolved.booking;
        const oldPhlebotomistId = booking.phlebotomistId;

        if (oldPhlebotomistId && String(oldPhlebotomistId) === String(newDriverObjectId)) {
            return res.status(400).json({
                success: false,
                message: "This phlebotomist is already assigned to this booking."
            });
        }

        const updateFields = {
            phlebotomistId: newDriverObjectId,
            status: 'Phlebotomist Assigned',
            startedAt: null,
            arrivedAt: null,
            collectedAt: null
        };

        if (!booking.tracking || !booking.tracking.otp) {
            updateFields['tracking.otp'] = Math.floor(100000 + Math.random() * 900000).toString();
        }

        const updateQuery = { $set: updateFields };
        if (oldPhlebotomistId) {
            updateQuery.$addToSet = { rejectedBy: oldPhlebotomistId };
        }

        const updatedBooking = await LabBooking.findByIdAndUpdate(
            booking._id,
            updateQuery,
            { new: true }
        );

        newDriver.status = 'Busy';
        await newDriver.save();

        if (oldPhlebotomistId) {
            const activeBookingsForOldDriver = await LabBooking.countDocuments({
                phlebotomistId: oldPhlebotomistId,
                status: { $in: ['Phlebotomist Assigned', 'Arrived', 'Sample Collected', 'Sample on the way to lab'] }
            });
            if (activeBookingsForOldDriver === 0) {
                await Driver.findByIdAndUpdate(oldPhlebotomistId, { status: 'Available' });
            }
        }

        res.json({
            success: true,
            message: "Phlebotomist re-assigned successfully.",
            data: updatedBooking
        });
    } catch (error) {
        console.error("reassignDriverStaff Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// GET LIVE TRACKING DETAILS FOR MODAL POPUP
// Endpoint: GET /provider/labs/booking-tracking/:orderId

// @desc    Get Lab Booking Tracking Details for Provider Modal (9 Steps Lifecycle)
// @route   GET /provider/labs/booking-tracking/:orderId
// @access  Private (Lab)
const getBookingTrackingDetails = async (req, res) => {
    try {
        const { orderId } = req.params;
        const labId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = {
            labId,
            ...(isObjectId ? { _id: orderId } : { bookingId: orderId })
        };

        const booking = await LabBooking.findOne(query)
            .populate('userId', 'name phone email profilePic')
            .populate('phlebotomistId', 'name phone vehicleNumber status location profilePic')
            .lean();

        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking not found." });
        }

        const statusHierarchy = {
            'Confirmed': 1,
            'Phlebotomist Assigned': 2,
            'Arrived': 3,
            'Sample Collected': 4,
            'Sample on the way to lab': 5,
            'Sample In-Transit': 5,
            'Sample Delivered to Lab': 6,
            'Sample Deposited': 6,
            'Testing': 7,
            'Report Generated': 8,
            'Completed': 9
        };

        const currentStep = statusHierarchy[booking.status] || 1;

        const steps = [
            { title: "Order Confirmed", step: 1, key: "Confirmed" },
            { title: "Phlebotomist Assigned", step: 2, key: "Phlebotomist Assigned" },
            { title: "Arrived at Location", step: 3, key: "Arrived" },
            { title: "Sample Collected", step: 4, key: "Sample Collected" },
            { title: "Sample on the way to lab", step: 5, key: "Sample on the way to lab" },
            { title: "Sample Delivered to Lab", step: 6, key: "Sample Delivered to Lab" },
            { title: "Testing in Progress", step: 7, key: "Testing" },
            { title: "Report Generated", step: 8, key: "Report Generated" },
            { title: "Completed", step: 9, key: "Completed" }
        ].map(s => ({
            ...s,
            isCompleted: currentStep >= s.step,
            isCurrent: currentStep === s.step
        }));

        res.status(200).json({
            success: true,
            data: {
                ...booking,
                currentStep,
                totalSteps: 9,
                lifecycleProgress: steps
            }
        });
    } catch (error) {
        console.error("Get Booking Tracking Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// GET SINGLE PHLEBOTOMIST DETAIL WITH ACTIVE PATIENT INFO
// Endpoint: GET /provider/labs/phlebotomist-detail/:phlebotomistId
const getPhlebotomistActiveDetail = async (req, res) => {
    try {
        const { phlebotomistId } = req.params;
        const labId = req.user.id;
 
        // 1. Phlebotomist details fetch karein aur verify karein ki yeh usi lab ka hai
        const phlebotomist = await Driver.findOne({ _id: phlebotomistId, vendorId: labId });
        if (!phlebotomist) {
            return res.status(404).json({
                success: false,
                message: "Phlebotomist not found or unauthorized."
            });
        }
 
        // Base response tayyar karein (Driver profile)
        const responseData = {
            phlebotomist: {
                id: phlebotomist._id,
                name: phlebotomist.name,
                phone: phlebotomist.phone,
                status: phlebotomist.status,
                profilePic: phlebotomist.profilePic || null,
                vehicleNumber: phlebotomist.vehicleNumber || null,
                vehicleType: phlebotomist.vehicleType || null,
                address: phlebotomist.address || null
            },
            activeBooking: null // By default isko null rakhenge
        };
 
        // 2. Agar driver 'Busy' hai, toh unka active task aur patient details fetch karein
        if (phlebotomist.status === 'Busy') {
            const activeBooking = await LabBooking.findOne({
                phlebotomistId: phlebotomistId,
                // Active task statuses jab tak sample lab me deposit nahi ho jata
                status: { $in: ['Phlebotomist Assigned', 'Sample Collected'] }
            }).populate('userId', 'name phone email');
 
            if (activeBooking) {
                const addr = activeBooking.address;
                const formattedAddress = addr
                    ? `${addr.houseNo ? addr.houseNo + ', ' : ''}${addr.sector ? addr.sector + ', ' : ''}${addr.landmark ? addr.landmark + ', ' : ''}${addr.city || ''}, ${addr.state || ''} - ${addr.pincode || ''}`
                    : "Address Details N/A";
 
                const primaryPatientName = activeBooking.patients?.[0]?.name || activeBooking.userId?.name || "Patient";
                const primaryPatientPhone = activeBooking.address?.phone || activeBooking.userId?.phone || "N/A";
 
                responseData.activeBooking = {
                    bookingMongoId: activeBooking._id,
                    bookingId: activeBooking.bookingId, // custom code string
                    bookingType: activeBooking.bookingType,
                    status: activeBooking.status,
                    amount: activeBooking.billSummary?.totalAmount || 0,
                    appointmentDate: activeBooking.appointmentDate,
                    appointmentTime: activeBooking.appointmentTime,
                    patientDetails: {
                        name: primaryPatientName,
                        phone: primaryPatientPhone,
                        address: formattedAddress,
                        patientsCount: activeBooking.patients?.length || 1
                    },
                    // Visual map rendering ya tracking timeline ke liye timestamps
                    timeline: {
                        startedAt: activeBooking.startedAt,
                        arrivedAt: activeBooking.arrivedAt,
                        collectedAt: activeBooking.collectedAt
                    }
                };
            }
        }
 
        res.status(200).json({
            success: true,
            data: responseData
        });
 
    } catch (error) {
        console.error("Error in getPhlebotomistActiveDetail:", error.message);
        res.status(500).json({ success: false, message: error.message });
    }
};

 const labWalkInNoShow = async (req, res) => {
    try {
        const { orderId, comments } = req.body;
        const labId = req.user.id;

        const booking = await LabBooking.findOne({ 
            _id: orderId, 
            labId, 
            collectionType: 'Visit Lab',
            status: { $in: ['Confirmed', 'Pending'] } 
        });

        if (!booking) {
            return res.status(404).json({ success: false, message: "Active walk-in booking record not found." });
        }

        const totalPaid = booking.billSummary?.totalAmount || 0;
        let noShowFee = 0;

        const config = await NoShowConfig.findOne({ vendorType: 'Lab', isActive: true });
        if (config && config.chargeValue > 0) {
            noShowFee = config.chargeType === 'Percentage'
                ? Math.round((totalPaid * config.chargeValue) / 100)
                : Math.min(config.chargeValue, totalPaid);
        }

        booking.status = 'No-Show';
        if (!booking.billSummary) booking.billSummary = {};
        booking.billSummary.noShowFeeApplied = noShowFee;
        booking.paymentStatus = noShowFee > 0 ? 'Refund-Initiated' : 'Refunded';
        booking.noShowComments = comments || "Patient did not arrive at physical lab desk.";

        await booking.save();

        res.json({ 
            success: true, 
            message: "Walk-In No-Show registered successfully. Refund initiated.", 
            noShowFeeApplied: noShowFee,
            data: booking
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Add Custom Parameter Field(s) under a Lab's Test
// @route   POST /provider/labs/report-templates/custom-parameter
// @access  Private (Lab / clinic-lab)
const addCustomParameterToLabTest = async (req, res) => {
    try {
        const labId = req.user.id;
        const { labTestId, masterTestId, testName, parameters, name, unit, minRef, maxRef, type, method, machine, interpretation } = req.body || {};

        const incomingParams = Array.isArray(parameters) && parameters.length > 0
            ? parameters
            : (name ? [{ name, unit, minRef, maxRef, type, method, machine, interpretation }] : []);

        if (incomingParams.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Provide parameter 'name' or 'parameters[]' array."
            });
        }

        const escapeRx = (s) => String(s).replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&').trim();
        let labTest = null;

        // 1. Try direct ID match (_id or masterTestId) in Lab's own catalog
        if (labTestId && isStrictObjectId(String(labTestId))) {
            labTest = await LabTest.findOne({
                labId,
                $or: [{ _id: labTestId }, { masterTestId: labTestId }]
            });
        } else if (masterTestId && isStrictObjectId(String(masterTestId))) {
            labTest = await LabTest.findOne({ labId, masterTestId });
        }

        // 2. Try exact or fuzzy testName match in Lab's own catalog
        if (!labTest && testName && String(testName).trim() !== '') {
            const cleanName = String(testName).trim();
            const exactRx = new RegExp(`^${escapeRx(cleanName)}$`, 'i');
            labTest = await LabTest.findOne({ labId, testName: exactRx });

            if (!labTest) {
                // Fuzzy word match e.g. "Complete Blood Count (CBC)" <-> "Complete Blood Count"
                const words = cleanName.replace(/[()]/g, ' ').split(/\s+/).filter(w => w.length >= 2);
                if (words.length > 0) {
                    const fuzzyRx = new RegExp(words.map(escapeRx).join('.*'), 'i');
                    labTest = await LabTest.findOne({ labId, testName: fuzzyRx });
                }
            }
        }

        // 3. Fallback: If not yet added in LabTest (common for Clinic Lab), check MasterLabTest & auto-link
        if (!labTest) {
            let masterTest = null;
            const candidateId = masterTestId || labTestId;

            if (candidateId && isStrictObjectId(String(candidateId))) {
                masterTest = await MasterLabTest.findById(candidateId).lean();
            } else if (testName && String(testName).trim() !== '') {
                const cleanName = String(testName).trim();
                masterTest = await MasterLabTest.findOne({
                    testName: new RegExp(`^${escapeRx(cleanName)}$`, 'i')
                }).lean();

                if (!masterTest) {
                    const words = cleanName.replace(/[()]/g, ' ').split(/\s+/).filter(w => w.length >= 2);
                    if (words.length > 0) {
                        masterTest = await MasterLabTest.findOne({
                            testName: new RegExp(words.map(escapeRx).join('.*'), 'i')
                        }).lean();
                    }
                }
            }

            if (masterTest) {
                labTest = await LabTest.create({
                    labId,
                    masterTestId: masterTest._id,
                    testName: masterTest.testName,
                    mainCategory: masterTest.mainCategory || 'Pathology',
                    sampleType: masterTest.sampleType || 'Blood',
                    precaution: masterTest.pretestPreparation || '',
                    amount: Number(masterTest.standardMRP || 0),
                    discountPercent: 0,
                    discountPrice: Number(masterTest.standardMRP || 0),
                    isActive: true,
                    customParameters: []
                });
            }
        }

        if (!labTest) {
            return res.status(404).json({
                success: false,
                message: "LabTest not found in your lab catalog or master catalog. Please provide a valid labTestId or testName."
            });
        }

        if (!Array.isArray(labTest.customParameters)) {
            labTest.customParameters = [];
        }

        incomingParams.forEach(p => {
            if (!p || !p.name || String(p.name).trim() === '') return;
            const cleanParamName = String(p.name).trim();
            const existingIdx = labTest.customParameters.findIndex(
                cp => cp.name.trim().toLowerCase() === cleanParamName.toLowerCase()
            );

            const formattedParam = {
                name: cleanParamName,
                unit: String(p.unit || "").trim(),
                minRef: String(p.minRef || "").trim(),
                maxRef: String(p.maxRef || "").trim(),
                type: p.type === 'text' ? 'text' : 'numeric',
                method: String(p.method || "N/A").trim(),
                machine: String(p.machine || "Automated Analyzer").trim(),
                interpretation: String(p.interpretation || "").trim(),
                isCustom: true
            };

            if (existingIdx > -1) {
                labTest.customParameters[existingIdx] = formattedParam;
            } else {
                labTest.customParameters.push(formattedParam);
            }
        });

        await labTest.save();

        return res.status(200).json({
            success: true,
            message: `Custom parameters saved for '${labTest.testName}'.`,
            data: {
                labTestId: labTest._id,
                masterTestId: labTest.masterTestId,
                testName: labTest.testName,
                customParameters: labTest.customParameters
            }
        });
    } catch (error) {
        console.error("addCustomParameterToLabTest Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};;

module.exports = { 
    getLabStats, 
    getOrders, 
    getOrderDetails,
    handleOrderAction, 
    scheduleLabCollection,
    collectLabSample,
    assignStaff, 
    updateProgressStatus, 
    uploadReport ,

    // New endpoints
    getReportData,            
    uploadClientGeneratedPDF,  
    getReportTemplates,
    getReportTemplatesDropdown,
    getReportTemplatesForBooking,
    saveDraftResults,
    getDraftResults,
    getLabOrderHistory,


    // Prescription Flow endpoints
    getProviderLabPrescriptionRequests,
    getProviderLabPrescriptionRequestDetails,
    startLabPrescriptionReview,
    submitLabReviewBill,
    rejectLabPrescriptionRequest,
    getAvailablePhlebotomists,              
    reassignDriverStaff   ,
    getBookingTrackingDetails,
    getPhlebotomistActiveDetail,
    labWalkInNoShow,
    markReportReady,
    addCustomParameterToLabTest
    
    
 
};