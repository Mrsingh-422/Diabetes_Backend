// controllers/clinic/clinicLabPanel/clinicLabAppointment.js

const Appointment = require('../../../models/Appointment');
const Lab = require('../../../models/Lab');
const LabTest = require('../../../models/LabTest');
const LabPackage = require('../../../models/LabPackage');
const MasterLabTest = require('../../../models/MasterLabTest');
const MasterLabPackage = require('../../../models/MasterLabPackage');
const { sendPushNotification } = require('../../../utils/notification');
const mongoose = require('mongoose');

// ==========================================
// Helper 1: Resolve Clinic-Lab Context (Only clinic-lab role allowed)
// ==========================================
const resolveLabContext = async (user) => {
    const role = String(user?.role || '').toLowerCase();

    if (role === 'clinic-lab' && user?.clinicId) {
        return {
            clinicId: user.clinicId,
            labId: user._id || user.id,
            clinicLab: user
        };
    }

    return { clinicId: null, labId: null, clinicLab: null };
};

// ==========================================
// Helper 2: Build Appointment ID Query (_id or bookingId)
// ==========================================
const buildIdQuery = (idParam) => {
    const cleanId = String(idParam || '').trim();
    if (!cleanId || ['undefined', 'null'].includes(cleanId.toLowerCase())) return null;
    return mongoose.Types.ObjectId.isValid(cleanId)
        ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
        : { bookingId: cleanId };
};

// ==========================================
// Helper 3: Compute Lab Total Amount
// ==========================================
const computeLabTotalAmount = (tests = []) => {
    return (tests || []).reduce((sum, t) => sum + (Number(t?.price) || 0), 0);
};

// ==========================================
// Helper 4: Safe JSON Parser (Supports both JSON & FormData)
// ==========================================
const parseJsonField = (val, fallback = []) => {
    if (val === undefined || val === null) return fallback;
    if (typeof val === 'string') {
        try {
            return JSON.parse(val);
        } catch (e) {
            return fallback;
        }
    }
    return val;
};

// ==========================================
// 1. GET CLINIC LAB TESTS & PACKAGES CATALOG
// @route   GET /api/clinic/lab-panel/tests-catalog?search=...&category=...
// @access  Private (clinic-lab)
// ==========================================
const getClinicLabTestsCatalog = async (req, res) => {
    try {
        const { clinicId, labId } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can access this endpoint.'
            });
        }

        const { search = '', category = '' } = req.query;
        const cleanSearch = String(search || '').trim();
        const cleanCategory = String(category || '').trim();

        const testQuery = { labId, isActive: { $ne: false } };
        const pkgQuery = { labId, isActive: { $ne: false } };

        if (cleanSearch) {
            const regex = new RegExp(cleanSearch, 'i');
            testQuery.$or = [{ testName: regex }, { mainCategory: regex }, { description: regex }];
            pkgQuery.$or = [{ packageName: regex }, { category: regex }, { shortDescription: regex }];
        }
        if (cleanCategory) {
            const catRegex = new RegExp(cleanCategory, 'i');
            testQuery.mainCategory = catRegex;
            pkgQuery.category = catRegex;
        }

        const [labTests, labPackages] = await Promise.all([
            LabTest.find(testQuery)
                .select('_id masterTestId testName mainCategory sampleType testType reportTime amount discountPercent discountPrice precaution')
                .sort({ testName: 1 })
                .lean(),
            LabPackage.find(pkgQuery)
                .select('_id masterPackageId packageName mainCategory category totalTestsIncluded sampleTypes reportTime mrp discountPercent offerPrice precaution')
                .sort({ packageName: 1 })
                .lean()
        ]);

        const coveredMasterTestIds = labTests.map((t) => t.masterTestId).filter(Boolean);
        const coveredMasterPkgIds = labPackages.map((p) => p.masterPackageId).filter(Boolean);

        const masterTestQuery = {
            isActive: { $ne: false },
            ...(coveredMasterTestIds.length > 0 ? { _id: { $nin: coveredMasterTestIds } } : {})
        };
        const masterPkgQuery = {
            isActive: { $ne: false },
            ...(coveredMasterPkgIds.length > 0 ? { _id: { $nin: coveredMasterPkgIds } } : {})
        };

        if (cleanSearch) {
            const regex = new RegExp(cleanSearch, 'i');
            masterTestQuery.$or = [{ testName: regex }, { mainCategory: regex }, { category: regex }];
            masterPkgQuery.$or = [{ packageName: regex }, { mainCategory: regex }, { category: regex }];
        }
        if (cleanCategory) {
            const catRegex = new RegExp(cleanCategory, 'i');
            masterTestQuery.mainCategory = catRegex;
            masterPkgQuery.category = catRegex;
        }

        const [masterTests, masterPackages] = await Promise.all([
            MasterLabTest.find(masterTestQuery)
                .select('_id testName mainCategory category sampleType pretestPreparation standardMRP')
                .sort({ testName: 1 })
                .lean(),
            MasterLabPackage.find(masterPkgQuery)
                .select('_id packageName mainCategory category tests sampleTypes reportTime preparations standardMRP')
                .sort({ packageName: 1 })
                .lean()
        ]);

        const tests = [
            ...labTests.map((t) => ({
                _id: t._id,
                testId: t._id,
                masterTestId: t.masterTestId || null,
                itemType: 'LabTest',
                name: t.testName,
                category: t.mainCategory || 'Pathology',
                sampleType: t.sampleType || 'Blood',
                reportTime: t.reportTime || '24 Hours',
                mrp: Number(t.amount || 0),
                price: Number(t.discountPrice ?? t.amount ?? 0),
                precaution: t.precaution || '',
                inClinicLab: true
            })),
            ...masterTests.map((mt) => ({
                _id: mt._id,
                testId: mt._id,
                masterTestId: mt._id,
                itemType: 'LabTest',
                name: mt.testName,
                category: mt.mainCategory || mt.category || 'Pathology',
                sampleType: mt.sampleType || 'Blood',
                reportTime: '24 Hours',
                mrp: Number(mt.standardMRP || 0),
                price: Number(mt.standardMRP || 0),
                precaution: mt.pretestPreparation || '',
                inClinicLab: false
            }))
        ];

        const packages = [
            ...labPackages.map((p) => ({
                _id: p._id,
                packageId: p._id,
                masterPackageId: p.masterPackageId || null,
                itemType: 'LabPackage',
                name: p.packageName,
                category: p.category || p.mainCategory || 'Full Body',
                totalTestsIncluded: p.totalTestsIncluded || 0,
                reportTime: p.reportTime || '24 Hours',
                mrp: Number(p.mrp || 0),
                price: Number(p.offerPrice ?? p.mrp ?? 0),
                precaution: p.precaution || '',
                inClinicLab: true
            })),
            ...masterPackages.map((mp) => ({
                _id: mp._id,
                packageId: mp._id,
                masterPackageId: mp._id,
                itemType: 'LabPackage',
                name: mp.packageName,
                category: mp.category || mp.mainCategory || 'Full Body',
                totalTestsIncluded: Array.isArray(mp.tests) ? mp.tests.length : 0,
                reportTime: mp.reportTime || '24 Hours',
                mrp: Number(mp.standardMRP || 0),
                price: Number(mp.standardMRP || 0),
                precaution: Array.isArray(mp.preparations) ? mp.preparations.join(', ') : '',
                inClinicLab: false
            }))
        ];

        return res.status(200).json({
            success: true,
            labId,
            testsCount: tests.length,
            packagesCount: packages.length,
            tests,
            packages
        });
    } catch (error) {
        console.error('Get Clinic Lab Tests Catalog Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 2. CLINIC LAB ACCEPTS OR REJECTS (WITH REASON) AN INCOMING LAB APPOINTMENT REQUEST
// @route   PATCH /api/clinic/lab-panel/doctor-referrals/:appointmentId/respond
// @access  Private (clinic-lab)
// ==========================================
const respondToClinicLabReferral = async (req, res) => {
    try {
        const { clinicId, labId, clinicLab } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can accept or reject lab requests.'
            });
        }

        const idQuery = buildIdQuery(
            req.params.appointmentId || req.params.id || req.body?.appointmentId || req.body?.bookingId
        );
        if (!idQuery) {
            return res.status(400).json({
                success: false,
                message: 'Valid appointmentId or bookingId is required.'
            });
        }

        const rawAction = String(req.body?.action || req.body?.status || '').trim().toLowerCase();
        let normalizedAction = null;
        if (['accept', 'accepted'].includes(rawAction)) {
            normalizedAction = 'Accepted';
        } else if (['reject', 'rejected', 'decline', 'declined'].includes(rawAction)) {
            normalizedAction = 'Rejected';
        }

        if (!normalizedAction) {
            return res.status(400).json({
                success: false,
                message: "Valid action ('Accept' or 'Reject') is required."
            });
        }

        const cleanReason = String(
            req.body?.rejectionReason || req.body?.reason || ''
        ).trim();

        if (normalizedAction === 'Rejected' && !cleanReason) {
            return res.status(400).json({
                success: false,
                message: 'Rejection reason is mandatory when rejecting a lab appointment request.'
            });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found or does not belong to your clinic.'
            });
        }

        const blockedAppointmentStatuses = [
            'Cancelled-By-User',
            'Cancelled-By-Doctor',
            'Cancelled-By-Clinic',
            'No-Show'
        ];
        if (blockedAppointmentStatuses.includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot respond because appointment is already '${appointment.status}'.`
            });
        }

        const currentReferral = appointment.clinicLabReferral;
        if (!currentReferral || currentReferral.status === 'None') {
            return res.status(400).json({
                success: false,
                message: 'No doctor-referred lab request found on this appointment.'
            });
        }

        const currentAcceptance = currentReferral.acceptanceStatus || 'Pending';

        if (normalizedAction === 'Accepted') {
            if (currentAcceptance === 'Accepted') {
                return res.status(400).json({
                    success: false,
                    message: 'This lab appointment request has already been Accepted.'
                });
            }
            if (currentAcceptance === 'Rejected' || currentReferral.status === 'Cancelled') {
                return res.status(400).json({
                    success: false,
                    message: 'Cannot accept a lab request that was already Rejected/Cancelled.'
                });
            }
        } else {
            // Reject validation
            if (currentAcceptance === 'Rejected' || currentReferral.status === 'Cancelled') {
                return res.status(400).json({
                    success: false,
                    message: 'This lab appointment request has already been Rejected.'
                });
            }
            if (['Sample-Collected', 'Report-Ready'].includes(currentReferral.status)) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot reject request because lab status is already '${currentReferral.status}'.`
                });
            }
        }

        const now = new Date();
        const labDisplayName = clinicLab?.name || 'Clinic Lab';

        appointment.clinicLabReferral.labId = labId;
        appointment.clinicLabReferral.acceptanceStatus = normalizedAction;
        appointment.clinicLabReferral.respondedAt = now;

        if (normalizedAction === 'Accepted') {
            appointment.clinicLabReferral.rejectionReason = '';
            if (req.body?.notes !== undefined) {
                appointment.clinicLabReferral.notes = String(req.body.notes).trim();
            }
            if (!appointment.clinicLabReferral.status || appointment.clinicLabReferral.status === 'None') {
                appointment.clinicLabReferral.status = 'Sent';
            }
        } else {
            appointment.clinicLabReferral.rejectionReason = cleanReason;
            appointment.clinicLabReferral.status = 'Cancelled';
        }

        await appointment.save();

        const notifyDoctorId = appointment.clinicLabReferral.sentBy || appointment.doctorId;

        Promise.allSettled([
            notifyDoctorId
                ? sendPushNotification(
                    notifyDoctorId,
                    'doctor',
                    normalizedAction === 'Accepted' ? 'Lab Request Accepted' : 'Lab Request Rejected',
                    normalizedAction === 'Accepted'
                        ? `${labDisplayName} accepted the lab test request for #${appointment.bookingId}.`
                        : `${labDisplayName} rejected the lab test request for #${appointment.bookingId}. Reason: "${cleanReason}"`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        acceptanceStatus: normalizedAction,
                        rejectionReason: normalizedAction === 'Rejected' ? cleanReason : '',
                        type: normalizedAction === 'Accepted' ? 'CLINIC_LAB_ACCEPTED' : 'CLINIC_LAB_REJECTED'
                    }
                )
                : Promise.resolve(),
            appointment.userId
                ? sendPushNotification(
                    appointment.userId,
                    'user',
                    normalizedAction === 'Accepted' ? 'Lab Appointment Accepted' : 'Lab Request Declined',
                    normalizedAction === 'Accepted'
                        ? `${labDisplayName} accepted your lab test request for #${appointment.bookingId}.`
                        : `${labDisplayName} could not process your lab test request for #${appointment.bookingId}. Reason: "${cleanReason}"`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        acceptanceStatus: normalizedAction,
                        type: normalizedAction === 'Accepted' ? 'CLINIC_LAB_ACCEPTED' : 'CLINIC_LAB_REJECTED'
                    }
                )
                : Promise.resolve()
        ]).catch(() => {});

        return res.status(200).json({
            success: true,
            action: normalizedAction,
            acceptanceStatus: normalizedAction,
            rejectionReason: normalizedAction === 'Rejected' ? cleanReason : '',
            message: normalizedAction === 'Accepted'
                ? `Lab appointment request #${appointment.bookingId} accepted successfully.`
                : `Lab appointment request #${appointment.bookingId} rejected.`,
            data: {
                appointmentId: appointment._id,
                bookingId: appointment.bookingId,
                clinicLabReferral: appointment.clinicLabReferral
            }
        });
    } catch (error) {
        console.error('Respond To Clinic Lab Referral Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 3. POST PERFORMED LAB TESTS, TICK/UNTICK AVAILABILITY, TEST NOTE & PAYMENT INFO
// (Never deletes existing doctor-referred tests)
// @route   POST /api/clinic/lab-panel/doctor-referrals/:appointmentId/tests
// @access  Private (clinic-lab)
// ==========================================
const addOrUpdateClinicLabTests = async (req, res) => {
    try {
        const { clinicId, labId, clinicLab } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can insert or update patient tests.'
            });
        }

        const idQuery = buildIdQuery(
            req.params.appointmentId || req.params.id || req.body?.appointmentId || req.body?.bookingId
        );
        if (!idQuery) {
            return res.status(400).json({
                success: false,
                message: 'Valid appointmentId or bookingId is required.'
            });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found or does not belong to your clinic.'
            });
        }

        const blockedStatuses = ['Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'];
        if (blockedStatuses.includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot update lab tests because appointment status is '${appointment.status}'.`
            });
        }

        if (
            appointment.clinicLabReferral?.acceptanceStatus === 'Rejected' ||
            appointment.clinicLabReferral?.status === 'Cancelled'
        ) {
            return res.status(400).json({
                success: false,
                message: 'Cannot update tests because this lab referral request was Rejected/Cancelled.'
            });
        }

        const body = req.body || {};
        const rawTestsInput = parseJsonField(body.tests, []);
        const currentReferral = appointment.clinicLabReferral || {};

        // Payment Mode Validation ('Online' or 'Offline')
        const rawPaymentMode = body.paymentMode !== undefined ? body.paymentMode : body.paymentMethod;
        let resolvedPaymentMode = currentReferral.paymentMode || '';
        if (rawPaymentMode !== undefined && rawPaymentMode !== null && String(rawPaymentMode).trim() !== '') {
            const cleanMode = String(rawPaymentMode).trim().toLowerCase();
            if (cleanMode === 'online') {
                resolvedPaymentMode = 'Online';
            } else if (cleanMode === 'offline') {
                resolvedPaymentMode = 'Offline';
            } else {
                return res.status(400).json({
                    success: false,
                    message: "Invalid paymentMode. Allowed values: 'Online' or 'Offline'."
                });
            }
        }

        // Payment Note Message
        const rawPaymentNote =
            body.paymentNotemessage !== undefined
                ? body.paymentNotemessage
                : (body.paymentNoteMessage !== undefined ? body.paymentNoteMessage : body.paymentNote);

        const resolvedPaymentNotemessage =
            rawPaymentNote !== undefined && rawPaymentNote !== null
                ? String(rawPaymentNote).trim()
                : (currentReferral.paymentNotemessage || '');

        let finalTests = Array.isArray(currentReferral.tests)
            ? currentReferral.tests.map((t) => (typeof t.toObject === 'function' ? t.toObject() : { ...t }))
            : [];

        if (!Array.isArray(rawTestsInput) || (rawTestsInput.length === 0 && finalTests.length === 0)) {
            return res.status(400).json({
                success: false,
                message: 'Please provide at least one test in tests[] array.'
            });
        }

        // Non-destructive upsert: existing doctor-referred tests are NEVER deleted
        for (const item of rawTestsInput) {
            if (!item || typeof item !== 'object') continue;

            const entryId = item._id && mongoose.Types.ObjectId.isValid(item._id) ? String(item._id) : null;
            const reqTestId = item.testId && mongoose.Types.ObjectId.isValid(item.testId) ? String(item.testId) : null;
            const reqPkgId = item.packageId && mongoose.Types.ObjectId.isValid(item.packageId) ? String(item.packageId) : null;
            const reqName = String(item.name || item.testName || '').trim();

            const matchIndex = finalTests.findIndex((existing) => {
                if (entryId && existing._id && String(existing._id) === entryId) return true;
                if (reqTestId && existing.testId && String(existing.testId) === reqTestId) return true;
                if (reqPkgId && existing.packageId && String(existing.packageId) === reqPkgId) return true;
                return existing.name && reqName && existing.name.trim().toLowerCase() === reqName.toLowerCase();
            });

            const existingTest = matchIndex !== -1 ? finalTests[matchIndex] : null;

            const hasExplicitPrice = item.price !== undefined && item.price !== null && String(item.price).trim() !== '';
            const explicitPrice = hasExplicitPrice ? Number(item.price) : null;

            if (hasExplicitPrice && (Number.isNaN(explicitPrice) || explicitPrice < 0)) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid price for test '${reqName || existingTest?.name || 'Unknown'}'. Price must be 0 or greater.`
                });
            }

            const isTickedVal = resolveLabTickBoolean(
                item,
                existingTest ? (existingTest.isTicked !== false && existingTest.isAvailable !== false) : true
            );

            const itemTestNote = item.testNote !== undefined
                ? String(item.testNote).trim()
                : (existingTest?.testNote || '');

            if (reqPkgId || (existingTest && existingTest.packageId && !reqTestId)) {
                const lookupPkgId = reqPkgId || String(existingTest.packageId);
                const pkg = mongoose.Types.ObjectId.isValid(lookupPkgId)
                    ? await LabPackage.findById(lookupPkgId).select('packageName offerPrice mrp precaution').lean()
                    : null;
                const masterPkg = !pkg && mongoose.Types.ObjectId.isValid(lookupPkgId)
                    ? await MasterLabPackage.findById(lookupPkgId).select('packageName standardMRP').lean()
                    : null;

                const resolvedName = reqName || existingTest?.name || pkg?.packageName || masterPkg?.packageName || '';
                if (!resolvedName) continue;

                const resolvedPrice = explicitPrice !== null
                    ? explicitPrice
                    : (existingTest?.price !== undefined
                        ? Number(existingTest.price)
                        : Number(pkg?.offerPrice ?? pkg?.mrp ?? masterPkg?.standardMRP ?? 0));

                const updatedEntry = {
                    ...(existingTest || {}),
                    testId: null,
                    packageId: pkg ? pkg._id : (existingTest?.packageId || null),
                    itemType: 'LabPackage',
                    name: resolvedName,
                    price: resolvedPrice,
                    instructions: String(item.instructions !== undefined ? item.instructions : (existingTest?.instructions ?? pkg?.precaution ?? '')).trim(),
                    isAvailable: isTickedVal,
                    isTicked: isTickedVal,
                    testNote: itemTestNote
                };

                if (matchIndex !== -1) finalTests[matchIndex] = updatedEntry;
                else finalTests.push(updatedEntry);
            } else if (reqTestId || (existingTest && existingTest.testId)) {
                const lookupTestId = reqTestId || String(existingTest.testId);
                const testDoc = mongoose.Types.ObjectId.isValid(lookupTestId)
                    ? await LabTest.findById(lookupTestId).select('testName discountPrice amount precaution').lean()
                    : null;
                const masterTest = !testDoc && mongoose.Types.ObjectId.isValid(lookupTestId)
                    ? await MasterLabTest.findById(lookupTestId).select('testName standardMRP pretestPreparation').lean()
                    : null;

                const resolvedName = reqName || existingTest?.name || testDoc?.testName || masterTest?.testName || '';
                if (!resolvedName) continue;

                const resolvedPrice = explicitPrice !== null
                    ? explicitPrice
                    : (existingTest?.price !== undefined
                        ? Number(existingTest.price)
                        : Number(testDoc?.discountPrice ?? testDoc?.amount ?? masterTest?.standardMRP ?? 0));

                const updatedEntry = {
                    ...(existingTest || {}),
                    testId: testDoc ? testDoc._id : (existingTest?.testId || null),
                    packageId: null,
                    itemType: 'LabTest',
                    name: resolvedName,
                    price: resolvedPrice,
                    instructions: String(item.instructions !== undefined ? item.instructions : (existingTest?.instructions ?? testDoc?.precaution ?? masterTest?.pretestPreparation ?? '')).trim(),
                    isAvailable: isTickedVal,
                    isTicked: isTickedVal,
                    testNote: itemTestNote
                };

                if (matchIndex !== -1) finalTests[matchIndex] = updatedEntry;
                else finalTests.push(updatedEntry);
            } else {
                const resolvedName = reqName || existingTest?.name || '';
                if (!resolvedName) continue;

                const cleanItemType = ['LabTest', 'LabPackage', 'Manual'].includes(item.itemType)
                    ? item.itemType
                    : (existingTest?.itemType || 'Manual');

                const resolvedPrice = explicitPrice !== null
                    ? explicitPrice
                    : (existingTest?.price !== undefined ? Number(existingTest.price) : 0);

                const updatedEntry = {
                    ...(existingTest || {}),
                    testId: existingTest?.testId || null,
                    packageId: existingTest?.packageId || null,
                    itemType: cleanItemType,
                    name: resolvedName,
                    price: resolvedPrice,
                    instructions: String(item.instructions !== undefined ? item.instructions : (existingTest?.instructions || '')).trim(),
                    isAvailable: isTickedVal,
                    isTicked: isTickedVal,
                    testNote: itemTestNote
                };

                if (matchIndex !== -1) finalTests[matchIndex] = updatedEntry;
                else finalTests.push(updatedEntry);
            }
        }

        const tickedTests = finalTests.filter((t) => t.isTicked !== false && t.isAvailable !== false);
        const untickedTests = finalTests.filter((t) => t.isTicked === false || t.isAvailable === false);
        const totalLabAmount = computeLabTotalAmount(finalTests);

        const rawTopTestNote = body.testNote !== undefined ? body.testNote : (body.labNote !== undefined ? body.labNote : body.unavailableNote);
        const resolvedTopTestNote = rawTopTestNote !== undefined
            ? String(rawTopTestNote).trim()
            : (currentReferral.testNote || '');

        const allowedPriorities = ['Routine', 'Urgent', 'Emergency'];
        const cleanPriority = body.priority && allowedPriorities.includes(body.priority)
            ? body.priority
            : (currentReferral.priority && allowedPriorities.includes(currentReferral.priority) ? currentReferral.priority : 'Routine');

        const allowedLabStatuses = ['Sent', 'Sample-Collected', 'Report-Ready'];
        let cleanStatus = currentReferral.status;
        if (body.status && allowedLabStatuses.includes(body.status)) {
            cleanStatus = body.status;
        } else if (!cleanStatus || ['None', 'Cancelled'].includes(cleanStatus)) {
            cleanStatus = tickedTests.length > 0 ? 'Sample-Collected' : 'Sent';
        }

        const mergedNotes = body.notes !== undefined
            ? String(body.notes).trim()
            : (currentReferral.notes || '');

        const now = new Date();

        const allowedPayStatuses = ['Pending', 'Paid'];
        const resolvedPaymentStatus =
            body.paymentStatus && allowedPayStatuses.includes(body.paymentStatus)
                ? body.paymentStatus
                : (resolvedPaymentMode ? 'Paid' : (currentReferral.paymentStatus || 'Pending'));

        const resolvedPaidAt =
            resolvedPaymentStatus === 'Paid'
                ? (currentReferral.paidAt || now)
                : null;

        appointment.clinicLabReferral = {
            labId,
            tests: finalTests,
            notes: mergedNotes,
            testNote: resolvedTopTestNote,
            priority: cleanPriority,
            status: cleanStatus,
            acceptanceStatus: 'Accepted',
            rejectionReason: '',
            respondedAt: currentReferral.respondedAt || now,
            sampleCollectedAt: currentReferral.sampleCollectedAt || null,
            paymentMode: resolvedPaymentMode,
            paymentNotemessage: resolvedPaymentNotemessage,
            paymentStatus: resolvedPaymentStatus,
            totalLabAmount,
            paidAt: resolvedPaidAt,
            sentAt: currentReferral.sentAt || now,
            sentBy: currentReferral.sentBy || appointment.doctorId || null
        };

        if (!appointment.clinicalSummary) appointment.clinicalSummary = {};
        appointment.clinicalSummary.investigation = finalTests.map((t) => t.name).join(', ');

        const incomingFiles = [];
        if (req.file) incomingFiles.push(`/uploads/doctor_reports/${req.file.filename}`);
        if (Array.isArray(req.files) && req.files.length > 0) {
            req.files.forEach((f) => incomingFiles.push(`/uploads/doctor_reports/${f.filename}`));
        }
        const bodyReports = parseJsonField(body.uploadedReports, []);
        if (Array.isArray(bodyReports)) {
            bodyReports.forEach((r) => {
                if (r && typeof r === 'string') incomingFiles.push(r.trim());
            });
        }
        if (incomingFiles.length > 0) {
            const existingReports = Array.isArray(appointment.clinicalSummary.uploadedReports)
                ? appointment.clinicalSummary.uploadedReports
                : [];
            appointment.clinicalSummary.uploadedReports = Array.from(new Set([...existingReports, ...incomingFiles]));
        }

        await appointment.save();

        const labDisplayName = clinicLab?.name || 'Clinic Lab';

        Promise.allSettled([
            appointment.userId
                ? sendPushNotification(
                    appointment.userId,
                    'user',
                    'Lab Tests Updated',
                    `${labDisplayName} confirmed ${tickedTests.length} of ${finalTests.length} test(s) (Total: ₹${totalLabAmount}) on #${appointment.bookingId}.`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        type: 'CLINIC_LAB_TESTS_UPDATED'
                    }
                )
                : Promise.resolve(),
            appointment.doctorId
                ? sendPushNotification(
                    appointment.doctorId,
                    'doctor',
                    'Lab Test Details Updated',
                    `${labDisplayName} marked ${tickedTests.length} available & ${untickedTests.length} unavailable test(s) for #${appointment.bookingId}.`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        type: 'CLINIC_LAB_TESTS_UPDATED'
                    }
                )
                : Promise.resolve()
        ]).catch(() => {});

        return res.status(200).json({
            success: true,
            message: `Lab tests availability, note, prices & payment details saved successfully for #${appointment.bookingId}.`,
            labBillingSummary: {
                totalTestsCount: finalTests.length,
                availableTestsCount: tickedTests.length,
                unavailableTestsCount: untickedTests.length,
                totalLabAmount,
                testNote: appointment.clinicLabReferral.testNote,
                paymentMode: appointment.clinicLabReferral.paymentMode,
                paymentStatus: appointment.clinicLabReferral.paymentStatus,
                paymentNotemessage: appointment.clinicLabReferral.paymentNotemessage,
                paidAt: appointment.clinicLabReferral.paidAt,
                status: appointment.clinicLabReferral.status,
                acceptanceStatus: appointment.clinicLabReferral.acceptanceStatus,
                priority: appointment.clinicLabReferral.priority
            },
            data: {
                appointmentId: appointment._id,
                bookingId: appointment.bookingId,
                clinicLabReferral: appointment.clinicLabReferral,
                clinicalSummary: appointment.clinicalSummary
            }
        });
    } catch (error) {
        console.error('Add Or Update Clinic Lab Tests Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 4. UPDATE LAB STATUS & UPLOAD REPORTS
// @route   PATCH /api/clinic/lab-panel/doctor-referrals/:appointmentId/status
// @access  Private (clinic-lab)
// ==========================================
const updateClinicLabStatusAndReports = async (req, res) => {
    try {
        const { clinicId, labId } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can update status.'
            });
        }

        const idQuery = buildIdQuery(req.params.appointmentId || req.params.id);
        if (!idQuery) {
            return res.status(400).json({ success: false, message: 'appointmentId is required.' });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({ success: false, message: 'Appointment not found in your clinic.' });
        }

        const { status, notes } = req.body || {};
        const allowedStatuses = ['Sent', 'Sample-Collected', 'Report-Ready', 'Cancelled'];

        if (status && !allowedStatuses.includes(status)) {
            return res.status(400).json({
                success: false,
                message: `Invalid lab status. Allowed values: ${allowedStatuses.join(', ')}`
            });
        }

        if (!appointment.clinicLabReferral) {
            appointment.clinicLabReferral = { tests: [] };
        }
        appointment.clinicLabReferral.labId = labId;
        if (status) appointment.clinicLabReferral.status = status;
        if (notes !== undefined) appointment.clinicLabReferral.notes = String(notes).trim();

        const uploadedPaths = [];
        if (req.file) uploadedPaths.push(`/uploads/doctor_reports/${req.file.filename}`);
        if (Array.isArray(req.files) && req.files.length > 0) {
            req.files.forEach((f) => uploadedPaths.push(`/uploads/doctor_reports/${f.filename}`));
        }
        if (uploadedPaths.length > 0) {
            if (!appointment.clinicalSummary) appointment.clinicalSummary = {};
            const prevReports = Array.isArray(appointment.clinicalSummary.uploadedReports)
                ? appointment.clinicalSummary.uploadedReports
                : [];
            appointment.clinicalSummary.uploadedReports = Array.from(new Set([...prevReports, ...uploadedPaths]));
            if (!status) {
                appointment.clinicLabReferral.status = 'Report-Ready';
            }
        }

        await appointment.save();

        if (appointment.clinicLabReferral.status === 'Report-Ready') {
            Promise.allSettled([
                appointment.userId
                    ? sendPushNotification(
                        appointment.userId,
                        'user',
                        'Lab Report Ready',
                        `Your lab test report for appointment #${appointment.bookingId} is ready.`,
                        { appointmentId: String(appointment._id), type: 'CLINIC_LAB_REPORT_READY' }
                    )
                    : Promise.resolve(),
                appointment.doctorId
                    ? sendPushNotification(
                        appointment.doctorId,
                        'doctor',
                        'Lab Report Ready',
                        `Lab report for patient #${appointment.bookingId} is now ready.`,
                        { appointmentId: String(appointment._id), type: 'CLINIC_LAB_REPORT_READY' }
                    )
                    : Promise.resolve()
            ]).catch(() => {});
        }

        return res.status(200).json({
            success: true,
            message: `Lab status updated to '${appointment.clinicLabReferral.status}'.`,
            data: {
                clinicLabReferral: appointment.clinicLabReferral,
                uploadedReports: appointment.clinicalSummary?.uploadedReports || []
            }
        });
    } catch (error) {
        console.error('Update Clinic Lab Status Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 5. TICK / UNTICK SINGLE LAB TEST AVAILABILITY + TEST NOTE (NO DELETE)
// @route   PATCH /api/clinic/lab-panel/doctor-referrals/:appointmentId/tests/:testEntryId/availability
// @access  Private (clinic-lab)
// ==========================================
const toggleClinicLabTestAvailability = async (req, res) => {
    try {
        const { clinicId, labId } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can update test availability.'
            });
        }

        const idQuery = buildIdQuery(req.params.appointmentId || req.params.id);
        const targetTestId = String(req.params.testEntryId || req.body?.testEntryId || '').trim();

        if (!idQuery || !targetTestId) {
            return res.status(400).json({
                success: false,
                message: 'appointmentId and testEntryId are required.'
            });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] })
            .select('_id clinicLabReferral')
            .lean();

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found in your clinic.'
            });
        }

        const existingReferral = appointment.clinicLabReferral || {};
        const tests = Array.isArray(existingReferral.tests) ? existingReferral.tests : [];

        const matchIndex = tests.findIndex(
            (t) =>
                (t?._id && String(t._id) === targetTestId) ||
                (t?.testId && String(t.testId) === targetTestId) ||
                (t?.packageId && String(t.packageId) === targetTestId)
        );

        if (matchIndex === -1) {
            return res.status(404).json({
                success: false,
                message: 'Lab test entry not found on this appointment.'
            });
        }

        const targetItem = tests[matchIndex];
        const body = req.body || {};

        // Self-contained Tick / Untick Boolean Resolver
        const rawTick =
            body.isTicked !== undefined
                ? body.isTicked
                : (body.isAvailable !== undefined
                    ? body.isAvailable
                    : (body.isSelected !== undefined ? body.isSelected : body.ticked));

        let nextTickState;
        if (rawTick === undefined || rawTick === null) {
            nextTickState = !(targetItem.isTicked !== false && targetItem.isAvailable !== false);
        } else if (typeof rawTick === 'boolean') {
            nextTickState = rawTick;
        } else if (typeof rawTick === 'string') {
            const norm = rawTick.trim().toLowerCase();
            nextTickState = norm === 'true' || norm === '1';
        } else {
            nextTickState = Boolean(rawTick);
        }

        let updatedPrice = Number(targetItem.price) || 0;
        if (body.price !== undefined && body.price !== null && String(body.price).trim() !== '') {
            const p = Number(body.price);
            if (Number.isNaN(p) || p < 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid price. Price must be 0 or greater.'
                });
            }
            updatedPrice = p;
        }

        const updatedTests = tests.map((t, idx) => {
            if (idx !== matchIndex) return t;
            return {
                ...t,
                isTicked: nextTickState,
                isAvailable: nextTickState,
                price: updatedPrice,
                testNote: body.testNote !== undefined ? String(body.testNote).trim() : (t.testNote || '')
            };
        });

        const totalLabAmount = updatedTests.reduce((sum, t) => {
            const isTicked = t?.isTicked !== false && t?.isAvailable !== false;
            return isTicked ? sum + (Number(t?.price) || 0) : sum;
        }, 0);

        const updatedOverallTestNote =
            body.overallTestNote !== undefined
                ? String(body.overallTestNote).trim()
                : (existingReferral.testNote || '');

        const updatedAppt = await Appointment.findOneAndUpdate(
            { _id: appointment._id },
            {
                $set: {
                    'clinicLabReferral.labId': labId,
                    'clinicLabReferral.tests': updatedTests,
                    'clinicLabReferral.totalLabAmount': totalLabAmount,
                    'clinicLabReferral.testNote': updatedOverallTestNote
                }
            },
            { new: true }
        )
            .select('clinicLabReferral')
            .lean();

        const savedReferral = updatedAppt?.clinicLabReferral || {};
        const savedTests = Array.isArray(savedReferral.tests) ? savedReferral.tests : updatedTests;
        const tickedCount = savedTests.filter((t) => t.isTicked !== false && t.isAvailable !== false).length;

        return res.status(200).json({
            success: true,
            message: `${targetItem.name} marked as ${nextTickState ? 'Available (Ticked)' : 'Not Available (Unticked)'}.`,
            labBillingSummary: {
                totalTestsCount: savedTests.length,
                availableTestsCount: tickedCount,
                unavailableTestsCount: savedTests.length - tickedCount,
                totalLabAmount,
                testNote: savedReferral.testNote || '',
                status: savedReferral.status || 'Sent'
            },
            data: savedReferral
        });
    } catch (error) {
        console.error('Toggle Clinic Lab Test Availability Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 6. CHANGE LAB STATUS TO 'Sample-Collected' (Or Revert to 'Sent')
// @route   PATCH /api/clinic/lab-panel/doctor-referrals/:appointmentId/sample-collected
// @access  Private (clinic-lab)
// ==========================================
const markClinicLabSampleCollected = async (req, res) => {
    try {
        const { clinicId, labId, clinicLab } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can update sample collection status.'
            });
        }

        const idQuery = buildIdQuery(
            req.params.appointmentId || req.params.id || req.body?.appointmentId || req.body?.bookingId
        );
        if (!idQuery) {
            return res.status(400).json({
                success: false,
                message: 'Valid appointmentId or bookingId is required.'
            });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found or does not belong to your clinic.'
            });
        }

        const blockedAppointmentStatuses = [
            'Cancelled-By-User',
            'Cancelled-By-Doctor',
            'Cancelled-By-Clinic',
            'No-Show'
        ];
        if (blockedAppointmentStatuses.includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot update sample status because appointment is '${appointment.status}'.`
            });
        }

        const currentReferral = appointment.clinicLabReferral;
        if (!currentReferral || currentReferral.status === 'None') {
            return res.status(400).json({
                success: false,
                message: 'No lab referral request found on this appointment.'
            });
        }

        if (currentReferral.acceptanceStatus === 'Rejected' || currentReferral.status === 'Cancelled') {
            return res.status(400).json({
                success: false,
                message: 'Cannot mark Sample-Collected because this lab request was Rejected/Cancelled.'
            });
        }

        if (currentReferral.status === 'Report-Ready') {
            return res.status(400).json({
                success: false,
                message: "Cannot change to 'Sample-Collected' because lab report is already 'Report-Ready'."
            });
        }

        const { isSampleCollected = true, status, notes } = req.body || {};
        const markCollected =
            status !== undefined
                ? String(status).trim() !== 'Sent'
                : (isSampleCollected === true || isSampleCollected === 'true');

        const nextStatus = markCollected ? 'Sample-Collected' : 'Sent';

        if (currentReferral.status === nextStatus && notes === undefined) {
            return res.status(400).json({
                success: false,
                message: `Lab status is already '${nextStatus}'.`
            });
        }

        const now = new Date();
        appointment.clinicLabReferral.labId = labId;
        appointment.clinicLabReferral.status = nextStatus;

        if (nextStatus === 'Sample-Collected') {
            appointment.clinicLabReferral.acceptanceStatus = 'Accepted';
            appointment.clinicLabReferral.rejectionReason = '';
            appointment.clinicLabReferral.respondedAt = currentReferral.respondedAt || now;
            appointment.clinicLabReferral.sampleCollectedAt = now;
        } else {
            appointment.clinicLabReferral.sampleCollectedAt = null;
        }

        if (notes !== undefined) {
            appointment.clinicLabReferral.notes = String(notes).trim();
        }

        await appointment.save();

        const labDisplayName = clinicLab?.name || 'Clinic Lab';
        const notifyDoctorId = appointment.clinicLabReferral.sentBy || appointment.doctorId;

        if (nextStatus === 'Sample-Collected') {
            Promise.allSettled([
                appointment.userId
                    ? sendPushNotification(
                        appointment.userId,
                        'user',
                        'Lab Sample Collected',
                        `${labDisplayName} has collected your sample for appointment #${appointment.bookingId}.`,
                        {
                            appointmentId: String(appointment._id),
                            bookingId: String(appointment.bookingId || ''),
                            status: 'Sample-Collected',
                            type: 'CLINIC_LAB_SAMPLE_COLLECTED'
                        }
                    )
                    : Promise.resolve(),
                notifyDoctorId
                    ? sendPushNotification(
                        notifyDoctorId,
                        'doctor',
                        'Patient Sample Collected',
                        `${labDisplayName} collected lab sample for patient #${appointment.bookingId}.`,
                        {
                            appointmentId: String(appointment._id),
                            bookingId: String(appointment.bookingId || ''),
                            status: 'Sample-Collected',
                            type: 'CLINIC_LAB_SAMPLE_COLLECTED'
                        }
                    )
                    : Promise.resolve()
            ]).catch(() => {});
        }

        return res.status(200).json({
            success: true,
            status: appointment.clinicLabReferral.status,
            isSampleCollected: appointment.clinicLabReferral.status === 'Sample-Collected',
            sampleCollectedAt: appointment.clinicLabReferral.sampleCollectedAt || null,
            message: appointment.clinicLabReferral.status === 'Sample-Collected'
                ? `Sample marked as 'Sample-Collected' for #${appointment.bookingId}.`
                : `Lab status reverted to 'Sent' for #${appointment.bookingId}.`,
            data: {
                appointmentId: appointment._id,
                bookingId: appointment.bookingId,
                clinicLabReferral: appointment.clinicLabReferral
            }
        });
    } catch (error) {
        console.error('Mark Clinic Lab Sample Collected Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};
module.exports = {
    getClinicLabTestsCatalog,
    respondToClinicLabReferral,
    addOrUpdateClinicLabTests,
    updateClinicLabStatusAndReports,
    markClinicLabSampleCollected,
    toggleClinicLabTestAvailability
};