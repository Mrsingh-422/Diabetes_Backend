// controllers/clinic/clinicPharmacyController.js
const Pharmacy = require('../../models/Pharmacy');
const Clinic = require('../../models/Clinic');
const ProfileUpdateRequest = require('../../models/ProfileUpdateRequest');
const Appointment = require('../../models/Appointment');
const Medicine = require('../../models/Medicine');
const MedicineInventory = require('../../models/MedicineInventory');
const {  sendPushNotification } = require('../../utils/notification');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { deleteFile } = require('../../utils/fileHandler');
const { notifyAdminsAndVendor } = require('../../utils/notification');

// ==========================================
// 1. ADD CLINIC PHARMACY (With Strict 1-Pharmacy Check & Timings)
// Endpoint: POST /api/clinic/pharmacy/add
// ==========================================
const addClinicPharmacy = async (req, res) => {
    try {
        const clinicId = req.user.id; // From protect('clinic')
        const files = req.files || {};

        // 🛡️ 1. STRICT CHECK: Ek clinic sirf 1 hi pharmacy bana sakti hai (jab tak delete na ho jaye)
        const existingClinicPharmacy = await Pharmacy.findOne({ clinicId, isClinic: true });
        if (existingClinicPharmacy) {
            // Disk Cleanup for uploaded files
            if (files.profileImage) deleteFile(`/uploads/pharmacies/${files.profileImage[0].filename}`);
            if (files.signatureImage) deleteFile(`/uploads/pharmacies/${files.signatureImage[0].filename}`);
            ['pharmacyImages', 'pharmacyCertificates', 'pharmacyLicenses', 'gstCertificates', 'drugLicenses', 'otherCertificates'].forEach(key => {
                if (files[key]) files[key].forEach(f => deleteFile(`/uploads/pharmacies/${f.filename}`));
            });

            return res.status(400).json({
                success: false,
                message: "A Pharmacy is already registered for this clinic facility. You cannot create another pharmacy unless the existing one is deleted."
            });
        }
        
        const {
            name,
            email,
            phone,
            alternatePhone,
            password,
            address,
            city,
            state,
            country = 'India',
            latitude = 0,
            longitude = 0,
            about = "",
            isHomeDeliveryAvailable = true,
            is24x7 = false,

            // ⏰ Timings & Holiday
            openingTime = "09:00 AM",
            closeTime = "09:00 PM",
            holiday = "Sunday",

            // Legal & Regulatory Fields
            cinNumber = "",
            gstNumber = "",
            tanNumber = "",
            panNumber = "",
            drugLicenseNumber = "",
            foodLicenseNumber = "",
            documentState = "",
            issuingAuthority = "",
            drugLicenseType = "Retail",

            bankDetails
        } = req.body;

        // 2. Validations
        if (!name || !phone) {
            return res.status(400).json({
                success: false,
                message: "Pharmacy Name and Phone Number are required."
            });
        }

        if (!password) {
            return res.status(400).json({
                success: false,
                message: "Password is required."
            });
        }

        // 3. Global Duplicate Check
        const query = [];
        if (email) query.push({ email: email.toLowerCase() });
        if (phone) query.push({ phone });

        const existing = await Pharmacy.findOne({ $or: query });
        if (existing) {
            return res.status(400).json({
                success: false,
                message: "A pharmacy with this Email or Phone number already exists."
            });
        }

        const clinic = await Clinic.findById(clinicId);
        if (!clinic) {
            return res.status(404).json({ success: false, message: "Clinic not found." });
        }

        // 4. Process Uploaded Files using pharmacyDocUploads
        const profileImagePath = files.profileImage?.[0] 
            ? `/uploads/pharmacies/${files.profileImage[0].filename}` 
            : null;

        const signatureImagePath = files.signatureImage?.[0] 
            ? `/uploads/pharmacies/${files.signatureImage[0].filename}` 
            : null;

        const documentsObj = {
            cinNumber,
            gstNumber,
            tanNumber,
            panNumber,
            drugLicenseNumber,
            foodLicenseNumber,
            documentState: documentState || state || "",
            issuingAuthority,
            drugLicenseType,
            signatureImage: signatureImagePath,
            pharmacyImages: files.pharmacyImages ? files.pharmacyImages.map(f => `/uploads/pharmacies/${f.filename}`) : [],
            pharmacyCertificates: files.pharmacyCertificates ? files.pharmacyCertificates.map(f => `/uploads/pharmacies/${f.filename}`) : [],
            pharmacyLicenses: files.pharmacyLicenses ? files.pharmacyLicenses.map(f => `/uploads/pharmacies/${f.filename}`) : [],
            gstCertificates: files.gstCertificates ? files.gstCertificates.map(f => `/uploads/pharmacies/${f.filename}`) : [],
            drugLicenses: files.drugLicenses ? files.drugLicenses.map(f => `/uploads/pharmacies/${f.filename}`) : [],
            otherCertificates: files.otherCertificates ? files.otherCertificates.map(f => `/uploads/pharmacies/${f.filename}`) : []
        };

        // 5. Hash Password & Parse JSONs
        const hashedPassword = await bcrypt.hash(String(password), 10);

        let parsedBankDetails = {};
        if (bankDetails) {
            try {
                parsedBankDetails = typeof bankDetails === 'string' ? JSON.parse(bankDetails) : bankDetails;
            } catch (e) {
                parsedBankDetails = {};
            }
        }

        const is24x7Bool = is24x7 === 'true' || is24x7 === true;

        // 6. Create Pharmacy with Pending status
        const newPharmacy = await Pharmacy.create({
            clinicId,
            isClinic: true,
            role: 'clinic-pharmacy',
            name,
            email: email ? email.toLowerCase() : undefined,
            phone,
            alternatePhone: alternatePhone || null,
            password: hashedPassword,

            country,
            state,
            city,
            address,
            location: {
                lat: Number(latitude),
                lng: Number(longitude)
            },

            about,
            isHomeDeliveryAvailable: isHomeDeliveryAvailable === 'true' || isHomeDeliveryAvailable === true,
            is24x7: is24x7Bool,
            openingTime: is24x7Bool ? "12:00 AM" : openingTime,
            closeTime: is24x7Bool ? "11:59 PM" : closeTime,
            holiday: is24x7Bool ? "None" : holiday,

            profileImage: profileImagePath,
            documents: documentsObj,
            bankDetails: parsedBankDetails,

            profileStatus: 'Pending',
            isActive: true,
            isOnline: false
        });

        const clinicName = clinic.clinicName || clinic.name || "Clinic";

        // 7. Create Admin Approval Request
        await ProfileUpdateRequest.create({
            vendorId: newPharmacy._id,
            vendorModel: 'Pharmacy',
            updatedFields: {
                name: newPharmacy.name,
                email: newPharmacy.email,
                phone: newPharmacy.phone,
                clinicId: clinicId,
                clinicName: clinicName,
                address: newPharmacy.address,
                city: newPharmacy.city,
                state: newPharmacy.state,
                openingTime: newPharmacy.openingTime,
                closeTime: newPharmacy.closeTime,
                holiday: newPharmacy.holiday,
                is24x7: newPharmacy.is24x7,
                documents: documentsObj,
                profileImage: profileImagePath
            },
            status: 'Pending'
        });

        // 8. Notify Admins
        try {
            await notifyAdminsAndVendor(
                newPharmacy._id,
                'pharmacy',
                "New Clinic Pharmacy Approval Request",
                `${clinicName} has registered a Clinic Pharmacy (${newPharmacy.name}). Please review documents for approval.`
            );
        } catch (notifErr) {
            console.error("Admin Notification error on pharmacy registration:", notifErr.message);
        }

        const responseData = newPharmacy.toObject();
        delete responseData.password;

        res.status(201).json({
            success: true,
            message: `Clinic Pharmacy '${newPharmacy.name}' registered successfully and submitted to Admin for approval.`,
            profileStatus: 'Pending',
            data: responseData
        });

    } catch (error) {
        console.error("Add Clinic Pharmacy Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 2. GET ALL PHARMACIES OF LOGGED-IN CLINIC
// Endpoint: GET /api/clinic/pharmacy/my-pharmacies
// ==========================================
const getMyClinicPharmacies = async (req, res) => {
    try {
        const clinicId = req.user.id;
        const pharmacies = await Pharmacy.find({ clinicId, isClinic: true })
            .select('-password -token -fcmToken')
            .sort({ createdAt: -1 });

        res.json({
            success: true,
            count: pharmacies.length,
            data: pharmacies
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 3. GET SINGLE CLINIC PHARMACY DETAILS
// Endpoint: GET /api/clinic/pharmacy/details/:id
// ==========================================
const getSingleClinicPharmacy = async (req, res) => {
    try {
        const { id } = req.params;
        const clinicId = req.user.id;

        const pharmacy = await Pharmacy.findOne({ _id: id, clinicId, isClinic: true })
            .select('-password -token -fcmToken');

        if (!pharmacy) {
            return res.status(404).json({ success: false, message: "Clinic pharmacy not found." });
        }

        res.json({
            success: true,
            data: pharmacy
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 4. UPDATE CLINIC PHARMACY (Submits to Admin Approval Queue if already Approved)
// Endpoint: PUT /api/clinic/pharmacy/update/:id
// ==========================================
const updateClinicPharmacy = async (req, res) => {
    try {
        const { id } = req.params;
        const clinicId = req.user.id;
        const files = req.files || {};
        const updates = { ...req.body };

        const pharmacy = await Pharmacy.findOne({ _id: id, clinicId, isClinic: true });
        if (!pharmacy) {
            return res.status(404).json({ success: false, message: "Pharmacy not found or unauthorized." });
        }

        // Security parameters exclusion
        delete updates.password;
        delete updates.role;
        delete updates.isClinic;
        delete updates.clinicId;
        delete updates.token;
        delete updates.fcmToken;
        delete updates.rejectionReason;

        // Check Unique Email / Phone if updating
        if (updates.email && updates.email.toLowerCase() !== pharmacy.email) {
            const emailExists = await Pharmacy.findOne({ _id: { $ne: id }, email: updates.email.toLowerCase() });
            if (emailExists) {
                return res.status(400).json({ success: false, message: "Email is already registered with another pharmacy." });
            }
            updates.email = updates.email.toLowerCase();
        }

        if (updates.phone && updates.phone !== pharmacy.phone) {
            const phoneExists = await Pharmacy.findOne({ _id: { $ne: id }, phone: updates.phone });
            if (phoneExists) {
                return res.status(400).json({ success: false, message: "Phone number is already in use." });
            }
        }

        // Documents handling
        const currentDocs = pharmacy.documents || {};
        const updatedDocs = {
            cinNumber: updates.cinNumber !== undefined ? updates.cinNumber : currentDocs.cinNumber,
            gstNumber: updates.gstNumber !== undefined ? updates.gstNumber : currentDocs.gstNumber,
            tanNumber: updates.tanNumber !== undefined ? updates.tanNumber : currentDocs.tanNumber,
            panNumber: updates.panNumber !== undefined ? updates.panNumber : currentDocs.panNumber,
            drugLicenseNumber: updates.drugLicenseNumber !== undefined ? updates.drugLicenseNumber : currentDocs.drugLicenseNumber,
            foodLicenseNumber: updates.foodLicenseNumber !== undefined ? updates.foodLicenseNumber : currentDocs.foodLicenseNumber,
            documentState: updates.documentState !== undefined ? updates.documentState : currentDocs.documentState,
            issuingAuthority: updates.issuingAuthority !== undefined ? updates.issuingAuthority : currentDocs.issuingAuthority,
            drugLicenseType: updates.drugLicenseType !== undefined ? updates.drugLicenseType : currentDocs.drugLicenseType,

            signatureImage: files.signatureImage?.[0]
                ? `/uploads/pharmacies/${files.signatureImage[0].filename}`
                : currentDocs.signatureImage,

            pharmacyImages: files.pharmacyImages
                ? files.pharmacyImages.map(f => `/uploads/pharmacies/${f.filename}`)
                : currentDocs.pharmacyImages,

            pharmacyCertificates: files.pharmacyCertificates
                ? files.pharmacyCertificates.map(f => `/uploads/pharmacies/${f.filename}`)
                : currentDocs.pharmacyCertificates,

            pharmacyLicenses: files.pharmacyLicenses
                ? files.pharmacyLicenses.map(f => `/uploads/pharmacies/${f.filename}`)
                : currentDocs.pharmacyLicenses,

            gstCertificates: files.gstCertificates
                ? files.gstCertificates.map(f => `/uploads/pharmacies/${f.filename}`)
                : currentDocs.gstCertificates,

            drugLicenses: files.drugLicenses
                ? files.drugLicenses.map(f => `/uploads/pharmacies/${f.filename}`)
                : currentDocs.drugLicenses,

            otherCertificates: files.otherCertificates
                ? files.otherCertificates.map(f => `/uploads/pharmacies/${f.filename}`)
                : currentDocs.otherCertificates
        };

        if (files.profileImage?.[0]) {
            updates.profileImage = `/uploads/pharmacies/${files.profileImage[0].filename}`;
        }

        updates.documents = updatedDocs;

        if (updates.latitude !== undefined || updates.longitude !== undefined) {
            updates.location = {
                lat: updates.latitude ? Number(updates.latitude) : pharmacy.location?.lat || 0,
                lng: updates.longitude ? Number(updates.longitude) : pharmacy.location?.lng || 0
            };
        }

        if (typeof updates.bankDetails === 'string') {
            try { updates.bankDetails = JSON.parse(updates.bankDetails); } catch (e) {}
        }

        const clinic = await Clinic.findById(clinicId).select('name clinicName');
        const isApproved = pharmacy.profileStatus === 'Approved';

        // 🚨 CASE 1: ALREADY APPROVED -> Send Request to Admin for Approval
        if (isApproved) {
            // Delete previously pending update files to avoid disk bloat
            const existingPending = await ProfileUpdateRequest.findOne({
                vendorId: pharmacy._id,
                vendorModel: 'Pharmacy',
                status: 'Pending'
            });

            if (existingPending) {
                if (updates.profileImage && existingPending.updatedFields?.profileImage) {
                    deleteFile(existingPending.updatedFields.profileImage);
                }
                await ProfileUpdateRequest.findByIdAndDelete(existingPending._id);
            }

            const request = await ProfileUpdateRequest.create({
                vendorId: pharmacy._id,
                vendorModel: 'Pharmacy',
                updatedFields: {
                    ...updates,
                    pharmacyId: pharmacy._id,
                    pharmacyName: pharmacy.name,
                    clinicId,
                    clinicName: clinic ? (clinic.clinicName || clinic.name) : "Clinic"
                },
                status: 'Pending'
            });

            // Notify Admin
            try {
                await notifyAdminsAndVendor(
                    pharmacy._id,
                    'pharmacy',
                    "Clinic Pharmacy Update Approval Request",
                    `${clinic ? (clinic.clinicName || clinic.name) : 'Clinic'} has submitted updated details for pharmacy '${pharmacy.name}'. Please review and approve.`
                );
            } catch (notifErr) {
                console.error("Admin notification error:", notifErr.message);
            }

            return res.json({
                success: true,
                message: `Profile update request for '${pharmacy.name}' submitted to Admin for approval.`,
                status: 'Pending',
                requestId: request._id,
                data: request
            });
        }

        // 🚨 CASE 2: FIRST-TIME ONBOARDING (Incomplete / Rejected / Pending State) -> Direct Update
        const updatedPharmacy = await Pharmacy.findByIdAndUpdate(
            id,
            { 
                $set: {
                    ...updates,
                    profileStatus: 'Pending',
                    rejectionReason: null
                }
            },
            { new: true }
        ).select('-password');

        res.json({
            success: true,
            message: "Clinic Pharmacy details updated and submitted for verification.",
            data: updatedPharmacy
        });

    } catch (error) {
        console.error("Update Clinic Pharmacy Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 5. TOGGLE PHARMACY ACTIVE/INACTIVE STATUS
// Endpoint: PATCH /api/clinic/pharmacy/toggle-status/:id
// ==========================================
const toggleClinicPharmacyStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const clinicId = req.user.id;

        const pharmacy = await Pharmacy.findOne({ _id: id, clinicId, isClinic: true });
        if (!pharmacy) {
            return res.status(404).json({ success: false, message: "Clinic Pharmacy not found." });
        }

        pharmacy.isActive = !pharmacy.isActive;
        await pharmacy.save();

        res.json({
            success: true,
            message: `Pharmacy '${pharmacy.name}' is now ${pharmacy.isActive ? 'Active' : 'Inactive'}.`,
            isActive: pharmacy.isActive
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 6. DELETE CLINIC PHARMACY
// Endpoint: DELETE /api/clinic/pharmacy/delete/:id
// ==========================================
const deleteClinicPharmacy = async (req, res) => {
    try {
        const { id } = req.params;
        const clinicId = req.user.id;

        const pharmacy = await Pharmacy.findOne({ _id: id, clinicId, isClinic: true });
        if (!pharmacy) {
            return res.status(404).json({ success: false, message: "Clinic Pharmacy not found or unauthorized." });
        }

        // Disk Cleanup for Uploaded Documents
        if (pharmacy.profileImage) deleteFile(pharmacy.profileImage);
        if (pharmacy.documents) {
            const docFields = ['pharmacyImages', 'pharmacyCertificates', 'pharmacyLicenses', 'gstCertificates', 'drugLicenses', 'otherCertificates'];
            docFields.forEach(field => {
                if (Array.isArray(pharmacy.documents[field])) {
                    pharmacy.documents[field].forEach(filePath => {
                        if (filePath) deleteFile(filePath);
                    });
                }
            });
            if (pharmacy.documents.signatureImage) deleteFile(pharmacy.documents.signatureImage);
        }

        await Pharmacy.findByIdAndDelete(id);

        res.json({
            success: true,
            message: `Clinic Pharmacy '${pharmacy.name}' and all associated documents removed successfully.`
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// GET CLINIC PHARMACY TIMINGS
// Endpoint: GET /api/clinic/pharmacy/timings
// ==========================================
const getClinicPharmacyTimings = async (req, res) => {
    try {
        const clinicId = req.user.id;
        const pharmacy = await Pharmacy.findOne({ clinicId, isClinic: true })
            .select('name is24x7 openingTime closeTime holiday');

        if (!pharmacy) {
            return res.status(404).json({ success: false, message: "Clinic Pharmacy not found." });
        }

        res.json({
            success: true,
            data: {
                is24x7: pharmacy.is24x7,
                openingTime: pharmacy.openingTime || "09:00 AM",
                closeTime: pharmacy.closeTime || "09:00 PM",
                holiday: pharmacy.holiday || "Sunday",
                displayTiming: pharmacy.is24x7 ? "Open 24x7" : `${pharmacy.openingTime} - ${pharmacy.closeTime}`
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// SET / UPDATE CLINIC PHARMACY TIMINGS
// Endpoint: PUT /api/clinic/pharmacy/timings
// ==========================================
const updateClinicPharmacyTimings = async (req, res) => {
    try {
        const clinicId = req.user.id;
        const { is24x7, openingTime, closeTime, holiday } = req.body;

        const pharmacy = await Pharmacy.findOne({ clinicId, isClinic: true });
        if (!pharmacy) {
            return res.status(404).json({ success: false, message: "Clinic Pharmacy not found." });
        }

        const is24x7Bool = is24x7 === true || is24x7 === 'true';

        pharmacy.is24x7 = is24x7Bool;
        pharmacy.openingTime = is24x7Bool ? "12:00 AM" : (openingTime || pharmacy.openingTime || "09:00 AM");
        pharmacy.closeTime = is24x7Bool ? "11:59 PM" : (closeTime || pharmacy.closeTime || "09:00 PM");
        pharmacy.holiday = is24x7Bool ? "None" : (holiday || pharmacy.holiday || "Sunday");

        await pharmacy.save();

        res.json({
            success: true,
            message: "Clinic Pharmacy timings updated successfully.",
            data: {
                is24x7: pharmacy.is24x7,
                openingTime: pharmacy.openingTime,
                closeTime: pharmacy.closeTime,
                holiday: pharmacy.holiday
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 9. GET ALL DOCTOR-REFERRED PHARMACY MEDICINE REQUESTS
// @route   GET /api/clinic/pharmacy/doctor-referrals?status=...&acceptanceStatus=...&search=...&page=1&limit=20
// @access  Private (Clinic or Clinic Pharmacy)
// ==========================================
const getClinicPharmacyDoctorReferrals = async (req, res) => {
    try {
        const modelName = req.user?.constructor?.modelName || '';
        const userRole = (req.user?.role || '').toLowerCase();
        const { status, acceptanceStatus, search, page = 1, limit = 20 } = req.query;

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, parseInt(limit, 10) || 20);
        const skip = (pageNum - 1) * limitNum;

        let clinicId = null;
        let pharmacyId = null;

        if (modelName === 'Clinic' || userRole === 'clinic') {
            clinicId = req.user.id;
            const clinicPharmacy = await Pharmacy.findOne({ clinicId, isClinic: true }).select('_id').lean();
            pharmacyId = clinicPharmacy?._id || null;
        } else {
            pharmacyId = req.user.id;
            clinicId = req.user.clinicId || null;
        }

        const andConditions = [];

        const cleanStatus = status ? String(status).trim() : '';
        const cleanAcceptanceStatus = acceptanceStatus ? String(acceptanceStatus).trim() : '';

        if (cleanStatus) {
            andConditions.push({ 'clinicPharmacyReferral.status': cleanStatus });
        } else if (cleanAcceptanceStatus.toLowerCase() === 'rejected') {
            andConditions.push({ 'clinicPharmacyReferral.status': 'Cancelled' });
        } else {
            andConditions.push({ 'clinicPharmacyReferral.status': { $in: ['Sent', 'Dispensed'] } });
        }

        if (cleanAcceptanceStatus) {
            if (cleanAcceptanceStatus.toLowerCase() === 'pending') {
                andConditions.push({
                    $or: [
                        { 'clinicPharmacyReferral.acceptanceStatus': 'Pending' },
                        { 'clinicPharmacyReferral.acceptanceStatus': { $exists: false } }
                    ]
                });
            } else {
                andConditions.push({ 'clinicPharmacyReferral.acceptanceStatus': cleanAcceptanceStatus });
            }
        }

        if (clinicId) {
            andConditions.push({ clinicId });
        }
        if (pharmacyId) {
            andConditions.push({
                $or: [
                    { 'clinicPharmacyReferral.pharmacyId': pharmacyId },
                    { 'clinicPharmacyReferral.pharmacyId': null }
                ]
            });
        }

        if (search && String(search).trim() !== '') {
            const regex = new RegExp(String(search).trim(), 'i');
            andConditions.push({
                $or: [
                    { bookingId: regex },
                    { formattedToken: regex },
                    { 'patients.patientName': regex },
                    { 'clinicPharmacyReferral.medicines.name': regex }
                ]
            });
        }

        const query = { $and: andConditions };

        const [totalDocs, appointments] = await Promise.all([
            Appointment.countDocuments(query),
            Appointment.find(query)
                .select('_id bookingId bookingType tokenNumber formattedToken appointmentDate appointmentTime patients userId doctorId clinicPharmacyReferral createdAt')
                .populate('userId', 'name phone email gender age')
                .populate('doctorId', 'name speciality cabinNumber profileImage')
                .populate('clinicPharmacyReferral.sentBy', 'name speciality cabinNumber')
                .populate('clinicPharmacyReferral.prescriptionId', 'pdfUrl diagnosis adviceGiven doctorSuggestions')
                .sort({ 'clinicPharmacyReferral.sentAt': -1, createdAt: -1 })
                .skip(skip)
                .limit(limitNum)
                .lean()
        ]);

        const data = appointments.map((appt) => {
            const primaryPatient = appt.patients?.[0] || {};
            const isSelf =
                Boolean(primaryPatient.isMainUser) ||
                (primaryPatient.relation || '').toLowerCase() === 'self' ||
                (primaryPatient.patientName || '').toLowerCase().includes('myself');

            const rawMeds = Array.isArray(appt.clinicPharmacyReferral?.medicines)
                ? appt.clinicPharmacyReferral.medicines
                : [];

            const normalizedMeds = rawMeds.map((m) => ({
                ...m,
                isAvailable: m.isAvailable !== false,
                isTicked: m.isTicked !== false && m.isAvailable !== false,
                medicineNote: m.medicineNote || ''
            }));

            const tickedMeds = normalizedMeds.filter((m) => m.isTicked);
            const computedTotal = computePharmacyTotalAmount(normalizedMeds);
            const finalTotalPharmacyAmount =
                appt.clinicPharmacyReferral?.totalPharmacyAmount !== undefined &&
                appt.clinicPharmacyReferral?.totalPharmacyAmount !== null &&
                (tickedMeds.length === 0 || Number(appt.clinicPharmacyReferral.totalPharmacyAmount) > 0)
                    ? Number(appt.clinicPharmacyReferral.totalPharmacyAmount)
                    : computedTotal;

            return {
                appointmentId: appt._id,
                bookingId: appt.bookingId,
                bookingType: appt.bookingType,
                formattedToken: appt.formattedToken || '',
                patient: {
                    name: isSelf ? (appt.userId?.name || primaryPatient.patientName) : primaryPatient.patientName,
                    age: primaryPatient.patientAge || appt.userId?.age || null,
                    gender: primaryPatient.gender || appt.userId?.gender || null,
                    phone: appt.userId?.phone || ''
                },
                referredByDoctor: appt.clinicPharmacyReferral?.sentBy || appt.doctorId || null,
                prescription: appt.clinicPharmacyReferral?.prescriptionId || null,
                status: appt.clinicPharmacyReferral?.status || 'Sent',
                acceptanceStatus: appt.clinicPharmacyReferral?.acceptanceStatus || 'Pending',
                rejectionReason: appt.clinicPharmacyReferral?.rejectionReason || '',
                respondedAt: appt.clinicPharmacyReferral?.respondedAt || null,
                notes: appt.clinicPharmacyReferral?.notes || '',
                medicineNote: appt.clinicPharmacyReferral?.medicineNote || '',
                totalMedicinesCount: normalizedMeds.length,
                availableMedicinesCount: tickedMeds.length,
                unavailableMedicinesCount: normalizedMeds.length - tickedMeds.length,
                totalPharmacyAmount: finalTotalPharmacyAmount,
                paymentMode: appt.clinicPharmacyReferral?.paymentMode || '',
                paymentNotemessage: appt.clinicPharmacyReferral?.paymentNotemessage || '',
                paymentStatus: appt.clinicPharmacyReferral?.paymentStatus || 'Pending',
                paidAt: appt.clinicPharmacyReferral?.paidAt || null,
                medicines: normalizedMeds,
                sentAt: appt.clinicPharmacyReferral?.sentAt || appt.createdAt
            };
        });

        return res.status(200).json({
            success: true,
            totalDocs,
            totalPages: Math.ceil(totalDocs / limitNum) || 1,
            currentPage: pageNum,
            count: data.length,
            data
        });
    } catch (error) {
        console.error('Get Clinic Pharmacy Doctor Referrals Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 10. GET SINGLE DOCTOR-REFERRED PHARMACY REQUEST DETAIL (Read-Only)
// @route   GET /api/clinic/pharmacy/doctor-referrals/:appointmentId
// @access  Private (Clinic or Clinic Pharmacy)
// ==========================================
const getClinicPharmacyDoctorReferralById = async (req, res) => {
    try {
        const modelName = req.user?.constructor?.modelName || '';
        const userRole = (req.user?.role || '').toLowerCase();
        const { appointmentId } = req.params;

        const idQuery = mongoose.Types.ObjectId.isValid(appointmentId)
            ? { $or: [{ _id: appointmentId }, { bookingId: appointmentId }] }
            : { bookingId: appointmentId };

        let clinicId = (modelName === 'Clinic' || userRole === 'clinic')
            ? req.user.id
            : (req.user.clinicId || null);

        const appointment = await Appointment.findOne({
            $and: [
                idQuery,
                ...(clinicId ? [{ clinicId }] : []),
                { 'clinicPharmacyReferral.status': { $ne: 'None' } }
            ]
        })
            .select('_id bookingId bookingType tokenNumber formattedToken appointmentDate appointmentTime patients userId doctorId clinicalSummary clinicPharmacyReferral')
            .populate('userId', 'name phone email gender age')
            .populate('doctorId', 'name speciality qualification cabinNumber profileImage')
            .populate('clinicPharmacyReferral.sentBy', 'name speciality cabinNumber')
            .populate('clinicPharmacyReferral.prescriptionId')
            .lean();

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: "Pharmacy medicine referral not found."
            });
        }

        const rawMeds = Array.isArray(appointment.clinicPharmacyReferral?.medicines)
            ? appointment.clinicPharmacyReferral.medicines
            : [];

        const normalizedMeds = rawMeds.map((m) => ({
            ...m,
            isAvailable: m.isAvailable !== false,
            isTicked: m.isTicked !== false && m.isAvailable !== false,
            medicineNote: m.medicineNote || ''
        }));

        const tickedMeds = normalizedMeds.filter((m) => m.isTicked);
        const computedTotal = computePharmacyTotalAmount(normalizedMeds);
        const finalTotalPharmacyAmount = Number(appointment.clinicPharmacyReferral?.totalPharmacyAmount) > 0
            ? Number(appointment.clinicPharmacyReferral.totalPharmacyAmount)
            : computedTotal;

        const normalizedPharmacyReferral = {
            ...(appointment.clinicPharmacyReferral || {}),
            medicines: normalizedMeds,
            medicineNote: appointment.clinicPharmacyReferral?.medicineNote || '',
            totalPharmacyAmount: finalTotalPharmacyAmount,
            acceptanceStatus: appointment.clinicPharmacyReferral?.acceptanceStatus || 'Pending',
            rejectionReason: appointment.clinicPharmacyReferral?.rejectionReason || '',
            respondedAt: appointment.clinicPharmacyReferral?.respondedAt || null,
            paymentMode: appointment.clinicPharmacyReferral?.paymentMode || '',
            paymentNotemessage: appointment.clinicPharmacyReferral?.paymentNotemessage || '',
            paymentStatus: appointment.clinicPharmacyReferral?.paymentStatus || 'Pending',
            paidAt: appointment.clinicPharmacyReferral?.paidAt || null
        };

        return res.status(200).json({
            success: true,
            data: {
                ...appointment,
                clinicPharmacyReferral: normalizedPharmacyReferral,
                pharmacyBillingSummary: {
                    totalMedicinesCount: normalizedMeds.length,
                    availableMedicinesCount: tickedMeds.length,
                    unavailableMedicinesCount: normalizedMeds.length - tickedMeds.length,
                    totalPharmacyAmount: finalTotalPharmacyAmount,
                    medicineNote: normalizedPharmacyReferral.medicineNote,
                    paymentMode: normalizedPharmacyReferral.paymentMode,
                    paymentNotemessage: normalizedPharmacyReferral.paymentNotemessage,
                    paymentStatus: normalizedPharmacyReferral.paymentStatus,
                    paidAt: normalizedPharmacyReferral.paidAt,
                    status: normalizedPharmacyReferral.status || 'None',
                    acceptanceStatus: normalizedPharmacyReferral.acceptanceStatus,
                    rejectionReason: normalizedPharmacyReferral.rejectionReason
                }
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};




// ==========================================
// Helpers for Clinic Pharmacy Panel Flow
// ==========================================
const resolvePharmacyContext = async (user) => {
    const modelName = user?.constructor?.modelName || '';
    const role = String(user?.role || '').toLowerCase();

    if (modelName === 'Clinic' || role === 'clinic') {
        const clinicId = user._id || user.id;
        const clinicPharmacy = await Pharmacy.findOne({ clinicId, isClinic: true })
            .select('_id name clinicId isClinic isActive')
            .lean();
        return {
            clinicId,
            pharmacyId: clinicPharmacy?._id || null,
            clinicPharmacy
        };
    }

    if (role === 'clinic-pharmacy' || (user?.isClinic && user?.clinicId)) {
        return {
            clinicId: user.clinicId || null,
            pharmacyId: user._id || user.id,
            clinicPharmacy: user
        };
    }

    return { clinicId: null, pharmacyId: null, clinicPharmacy: null };
};

const buildPharmacyApptIdQuery = (idParam) => {
    const cleanId = String(idParam || '').trim();
    if (!cleanId || ['undefined', 'null'].includes(cleanId.toLowerCase())) return null;
    return mongoose.Types.ObjectId.isValid(cleanId)
        ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
        : { bookingId: cleanId };
};

const parsePharmacyJsonField = (val, fallback = []) => {
    if (val === undefined || val === null) return fallback;
    if (typeof val === 'string') {
        try { return JSON.parse(val); } catch (e) { return fallback; }
    }
    return val;
};

// ==========================================
// Helper: Calculate Total ONLY for Ticked/Available Medicines
// ==========================================
const computePharmacyTotalAmount = (medicines = []) => {
    return (medicines || []).reduce((sum, m) => {
        const isTicked = m?.isTicked !== false && m?.isAvailable !== false;
        if (!isTicked) return sum; // Unticked medicine price total me add nahi hogi
        const price = Number(m?.unitPrice || 0);
        const qty = Math.max(1, Number(m?.quantity) || 1);
        return sum + (price * qty);
    }, 0);
};

// Helper: Resolve Boolean Tick/Untick Value
const resolveTickBoolean = (item = {}, fallback = true) => {
    const raw =
        item.isTicked !== undefined
            ? item.isTicked
            : (item.isAvailable !== undefined
                ? item.isAvailable
                : (item.isSelected !== undefined ? item.isSelected : item.ticked));

    if (raw === undefined || raw === null) return fallback;
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'string') return raw.trim().toLowerCase() === 'true';
    return Boolean(raw);
};

const parseMedicineScheduleFields = (m = {}) => {
    const rawDoseInterval = String(m.doseInterval || m.dose || '').trim();
    let scheduleInput = m.timeSchedule || {};
    if (typeof scheduleInput === 'string') {
        try { scheduleInput = JSON.parse(scheduleInput); } catch (e) { scheduleInput = {}; }
    }

    let morning = Boolean(scheduleInput.morning);
    let afternoon = Boolean(scheduleInput.afternoon);
    let evening = Boolean(scheduleInput.evening);
    let night = Boolean(scheduleInput.night);

    if (!morning && !afternoon && !evening && !night && rawDoseInterval) {
        const parts = rawDoseInterval.split('-').map((p) => Number(p.trim()));
        if (parts.length === 3) {
            morning = parts[0] > 0;
            afternoon = parts[1] > 0;
            night = parts[2] > 0;
        } else if (parts.length === 4) {
            morning = parts[0] > 0;
            afternoon = parts[1] > 0;
            evening = parts[2] > 0;
            night = parts[3] > 0;
        }
    }

    const finalDoseInterval = rawDoseInterval || `${morning ? 1 : 0}-${afternoon ? 1 : 0}-${night ? 1 : 0}`;
    const customTimes = Array.isArray(scheduleInput.customTimes)
        ? scheduleInput.customTimes.map((t) => String(t).trim()).filter(Boolean)
        : [];

    return {
        dose: finalDoseInterval,
        doseInterval: finalDoseInterval,
        frequency: String(m.frequency || 'q.d.').trim(),
        duration: String(m.duration || '5 Days').trim(),
        dispenseQuantity: String(m.dispenseQuantity || `${Math.max(1, Number(m.quantity) || 1)} Units`).trim(),
        administrationTiming: String(m.administrationTiming || m.instructions || scheduleInput.mealRelation || '').trim(),
        instructions: String(m.instructions || m.administrationTiming || scheduleInput.mealRelation || '').trim(),
        timeSchedule: {
            morning,
            afternoon,
            evening,
            night,
            mealRelation: String(scheduleInput.mealRelation || '').trim(),
            customTimes
        }
    };
};

// ==========================================
// 11. GET ALL MEDICINES FROM DATABASE (With Optional Clinic Pharmacy Stock & Price Info)
// @route   GET /api/clinic/pharmacy/medicines-catalog?search=...&page=1&limit=50&all=false
// @access  Private (clinic-pharmacy )
// ==========================================
const getClinicPharmacyMedicinesCatalog = async (req, res) => {
    try {
        const { clinicId, pharmacyId } = await resolvePharmacyContext(req.user);
        if (!clinicId || !pharmacyId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Pharmacy can access this catalog.'
            });
        }

        const { search = '', page = 1, limit = 50, all = 'false' } = req.query;
        const cleanSearch = String(search || '').trim();
        const fetchAll = all === 'true' || String(limit).toLowerCase() === 'all';
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, parseInt(limit, 10) || 50);
        const skip = (pageNum - 1) * limitNum;

        // Query ALL medicines from Master Medicine DB Collection
        const masterQuery = {};
        if (cleanSearch) {
            const regex = new RegExp(cleanSearch, 'i');
            masterQuery.$or = [
                { name: regex },
                { salt_composition: regex },
                { primary_use: regex },
                { manufacturers: regex }
            ];
        }

        const totalDocs = await Medicine.countDocuments(masterQuery);

        let medQuery = Medicine.find(masterQuery)
            .select('name salt_composition manufacturers packaging mrp best_price prescription_required image_url primary_use')
            .sort({ name: 1 });

        if (!fetchAll) {
            medQuery = medQuery.skip(skip).limit(limitNum);
        }

        const medicines = await medQuery.lean();

        // Attach Clinic Pharmacy inventory stock/price if available (does NOT exclude other DB medicines)
        let inventoryByMedicineId = new Map();
        if (medicines.length > 0) {
            const medicineIds = medicines.map((m) => m._id);
            const invItems = await MedicineInventory.find({
                pharmacyId,
                medicineId: { $in: medicineIds },
                is_available: true
            }).lean();

            invItems.forEach((inv) => {
                inventoryByMedicineId.set(String(inv.medicineId), inv);
            });
        }

        const formattedMedicines = medicines.map((med) => {
            const inv = inventoryByMedicineId.get(String(med._id)) || null;
            return {
                _id: med._id,
                medicineId: med._id,
                inventoryId: inv ? inv._id : null,
                name: med.name || '',
                saltComposition: med.salt_composition || '',
                manufacturers: med.manufacturers || '',
                packaging: med.packaging || '1 Strip',
                primaryUse: med.primary_use || '',
                prescriptionRequired: med.prescription_required || 'No',
                mrp: Number(inv?.mrp || med.mrp || 0),
                sellingPrice: Number(inv?.vendor_price ?? inv?.mrp ?? med.best_price ?? med.mrp ?? 0),
                unitPrice: Number(inv?.vendor_price ?? inv?.mrp ?? med.best_price ?? med.mrp ?? 0),
                stockQuantity: inv ? (inv.stock_quantity || 0) : 0,
                batchNumber: inv ? inv.batch_number : null,
                expiryDate: inv ? (inv.expiry_date || null) : null,
                imageUrl: Array.isArray(med.image_url) && med.image_url.length > 0 ? med.image_url[0] : null,
                inClinicPharmacy: Boolean(inv)
            };
        });

        return res.status(200).json({
            success: true,
            pharmacyId,
            totalDocs,
            totalPages: fetchAll ? 1 : (Math.ceil(totalDocs / limitNum) || 1),
            currentPage: fetchAll ? 1 : pageNum,
            count: formattedMedicines.length,
            data: formattedMedicines
        });
    } catch (error) {
        console.error('Get Clinic Pharmacy Medicines Catalog Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 12. CLINIC PHARMACY ACCEPTS OR REJECTS (WITH REASON) AN INCOMING PHARMACY REFERRAL
// @route   PATCH /api/clinic/pharmacy/doctor-referrals/:appointmentId/respond
// @access  Private (clinic-pharmacy )
// ==========================================
const respondToClinicPharmacyReferral = async (req, res) => {
    try {
        const { clinicId, pharmacyId, clinicPharmacy } = await resolvePharmacyContext(req.user);
        if (!clinicId || !pharmacyId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Pharmacy can accept or reject requests.'
            });
        }

        const idQuery = buildPharmacyApptIdQuery(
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
                message: 'Rejection reason is mandatory when rejecting a pharmacy request.'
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

        const currentReferral = appointment.clinicPharmacyReferral;
        if (!currentReferral || currentReferral.status === 'None') {
            return res.status(400).json({
                success: false,
                message: 'No doctor-referred pharmacy request found on this appointment.'
            });
        }

        const currentAcceptance = currentReferral.acceptanceStatus || 'Pending';

        if (normalizedAction === 'Accepted') {
            if (currentAcceptance === 'Accepted') {
                return res.status(400).json({
                    success: false,
                    message: 'This pharmacy request has already been Accepted.'
                });
            }
            if (currentAcceptance === 'Rejected' || currentReferral.status === 'Cancelled') {
                return res.status(400).json({
                    success: false,
                    message: 'Cannot accept a pharmacy request that was already Rejected/Cancelled.'
                });
            }
        } else {
            if (currentAcceptance === 'Rejected' || currentReferral.status === 'Cancelled') {
                return res.status(400).json({
                    success: false,
                    message: 'This pharmacy request has already been Rejected.'
                });
            }
            if (currentReferral.status === 'Dispensed') {
                return res.status(400).json({
                    success: false,
                    message: 'Cannot reject request because medicines are already Dispensed.'
                });
            }
        }

        const now = new Date();
        const pharmacyDisplayName = clinicPharmacy?.name || 'Clinic Pharmacy';

        appointment.clinicPharmacyReferral.pharmacyId = pharmacyId;
        appointment.clinicPharmacyReferral.acceptanceStatus = normalizedAction;
        appointment.clinicPharmacyReferral.respondedAt = now;

        if (normalizedAction === 'Accepted') {
            appointment.clinicPharmacyReferral.rejectionReason = '';
            if (req.body?.notes !== undefined) {
                appointment.clinicPharmacyReferral.notes = String(req.body.notes).trim();
            }
            if (!appointment.clinicPharmacyReferral.status || appointment.clinicPharmacyReferral.status === 'None') {
                appointment.clinicPharmacyReferral.status = 'Sent';
            }
        } else {
            appointment.clinicPharmacyReferral.rejectionReason = cleanReason;
            appointment.clinicPharmacyReferral.status = 'Cancelled';
        }

        await appointment.save();

        const notifyDoctorId = appointment.clinicPharmacyReferral.sentBy || appointment.doctorId;

        Promise.allSettled([
            notifyDoctorId
                ? sendPushNotification(
                    notifyDoctorId,
                    'doctor',
                    normalizedAction === 'Accepted' ? 'Pharmacy Request Accepted' : 'Pharmacy Request Rejected',
                    normalizedAction === 'Accepted'
                        ? `${pharmacyDisplayName} accepted the medicine referral for #${appointment.bookingId}.`
                        : `${pharmacyDisplayName} rejected the medicine referral for #${appointment.bookingId}. Reason: "${cleanReason}"`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        acceptanceStatus: normalizedAction,
                        rejectionReason: normalizedAction === 'Rejected' ? cleanReason : '',
                        type: normalizedAction === 'Accepted' ? 'CLINIC_PHARMACY_ACCEPTED' : 'CLINIC_PHARMACY_REJECTED'
                    }
                )
                : Promise.resolve(),
            appointment.userId
                ? sendPushNotification(
                    appointment.userId,
                    'user',
                    normalizedAction === 'Accepted' ? 'Pharmacy Order Accepted' : 'Pharmacy Request Declined',
                    normalizedAction === 'Accepted'
                        ? `${pharmacyDisplayName} accepted your medicine prescription for #${appointment.bookingId}.`
                        : `${pharmacyDisplayName} could not fulfill your prescription for #${appointment.bookingId}. Reason: "${cleanReason}"`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        acceptanceStatus: normalizedAction,
                        type: normalizedAction === 'Accepted' ? 'CLINIC_PHARMACY_ACCEPTED' : 'CLINIC_PHARMACY_REJECTED'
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
                ? `Pharmacy request #${appointment.bookingId} accepted successfully.`
                : `Pharmacy request #${appointment.bookingId} rejected.`,
            data: {
                appointmentId: appointment._id,
                bookingId: appointment.bookingId,
                clinicPharmacyReferral: appointment.clinicPharmacyReferral
            }
        });
    } catch (error) {
        console.error('Respond To Clinic Pharmacy Referral Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 13. POST MEDICINES, TICK/UNTICK AVAILABILITY, MEDICINE NOTE & PAYMENT INFO
// @route   POST /api/clinic/pharmacy/doctor-referrals/:appointmentId/medicines
// @access  Private (clinic-pharmacy)
// ==========================================
const addOrUpdateClinicPharmacyMedicines = async (req, res) => {
    try {
        const { clinicId, pharmacyId, clinicPharmacy } = await resolvePharmacyContext(req.user);
        if (!clinicId || !pharmacyId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Pharmacy can update medicines.'
            });
        }

        const idQuery = buildPharmacyApptIdQuery(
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
                message: `Cannot update medicines because appointment status is '${appointment.status}'.`
            });
        }

        if (
            appointment.clinicPharmacyReferral?.acceptanceStatus === 'Rejected' ||
            appointment.clinicPharmacyReferral?.status === 'Cancelled'
        ) {
            return res.status(400).json({
                success: false,
                message: 'Cannot update medicines because this pharmacy referral request was Rejected/Cancelled.'
            });
        }

        const body = req.body || {};
        const rawMedsInput = parsePharmacyJsonField(body.medicines, []);
        const currentReferral = appointment.clinicPharmacyReferral || {};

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

        let finalMeds = Array.isArray(currentReferral.medicines)
            ? currentReferral.medicines.map((m) => (typeof m.toObject === 'function' ? m.toObject() : { ...m }))
            : [];

        if (!Array.isArray(rawMedsInput) || (rawMedsInput.length === 0 && finalMeds.length === 0)) {
            return res.status(400).json({
                success: false,
                message: 'Please provide at least one medicine in medicines[] array.'
            });
        }

        // Non-destructive upsert: existing doctor-referred medicines are NEVER deleted
        for (const item of rawMedsInput) {
            if (!item || typeof item !== 'object') continue;

            const entryId = item._id && mongoose.Types.ObjectId.isValid(item._id) ? String(item._id) : null;
            const reqMedId = item.medicineId && mongoose.Types.ObjectId.isValid(item.medicineId) ? String(item.medicineId) : null;
            const reqName = String(item.name || item.medicineName || '').trim();

            const matchIndex = finalMeds.findIndex((existing) => {
                if (entryId && existing._id && String(existing._id) === entryId) return true;
                if (reqMedId && existing.medicineId && String(existing.medicineId) === reqMedId) return true;
                return existing.name && reqName && existing.name.trim().toLowerCase() === reqName.toLowerCase();
            });

            const existingMed = matchIndex !== -1 ? finalMeds[matchIndex] : null;

            const rawPriceInput = item.unitPrice !== undefined ? item.unitPrice : item.price;
            const hasExplicitPrice = rawPriceInput !== undefined && rawPriceInput !== null && String(rawPriceInput).trim() !== '';
            const explicitPrice = hasExplicitPrice ? Number(rawPriceInput) : null;

            if (hasExplicitPrice && (Number.isNaN(explicitPrice) || explicitPrice < 0)) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid price for medicine '${reqName || existingMed?.name || 'Unknown'}'. Price must be 0 or greater.`
                });
            }

            let medDoc = null;
            let invDoc = null;
            const lookupMedId = reqMedId || (existingMed?.medicineId ? String(existingMed.medicineId) : null);

            if (lookupMedId && mongoose.Types.ObjectId.isValid(lookupMedId)) {
                medDoc = await Medicine.findById(lookupMedId)
                    .select('name salt_composition packaging best_price mrp')
                    .lean();

                invDoc = await MedicineInventory.findOne({
                    pharmacyId,
                    medicineId: lookupMedId,
                    is_available: true
                }).lean();
            }

            const resolvedName = reqName || existingMed?.name || medDoc?.name || '';
            if (!resolvedName) continue;

            const resolvedUnitPrice = explicitPrice !== null
                ? explicitPrice
                : (existingMed?.unitPrice !== undefined
                    ? Number(existingMed.unitPrice)
                    : Number(invDoc?.vendor_price ?? invDoc?.mrp ?? medDoc?.best_price ?? medDoc?.mrp ?? 0));

            const isTickedVal = resolveTickBoolean(
                item,
                existingMed ? (existingMed.isTicked !== false && existingMed.isAvailable !== false) : true
            );

            const itemMedicineNote = item.medicineNote !== undefined
                ? String(item.medicineNote).trim()
                : (existingMed?.medicineNote || '');

            const qty = item.quantity !== undefined
                ? Math.max(1, Number(item.quantity) || 1)
                : Math.max(1, Number(existingMed?.quantity) || 1);

            if (existingMed) {
                const updatedSchedule = (item.doseInterval || item.dose || item.timeSchedule || item.frequency || item.duration || item.instructions)
                    ? parseMedicineScheduleFields({ ...existingMed, ...item, quantity: qty })
                    : {
                        dose: existingMed.dose || '',
                        doseInterval: existingMed.doseInterval || '',
                        frequency: existingMed.frequency || '',
                        duration: existingMed.duration || '',
                        dispenseQuantity: existingMed.dispenseQuantity || '',
                        administrationTiming: existingMed.administrationTiming || '',
                        instructions: existingMed.instructions || '',
                        timeSchedule: existingMed.timeSchedule || {}
                    };

                finalMeds[matchIndex] = {
                    ...existingMed,
                    medicineId: medDoc?._id || existingMed.medicineId || (reqMedId || null),
                    name: resolvedName,
                    saltComposition: String(item.saltComposition || existingMed.saltComposition || medDoc?.salt_composition || '').trim(),
                    packaging: String(item.packaging || existingMed.packaging || medDoc?.packaging || '').trim(),
                    strength: String(item.strength !== undefined ? item.strength : (existingMed.strength || '')).trim(),
                    quantity: qty,
                    unitPrice: resolvedUnitPrice,
                    isAvailable: isTickedVal,
                    isTicked: isTickedVal,
                    medicineNote: itemMedicineNote,
                    ...updatedSchedule
                };
            } else {
                const scheduleFields = parseMedicineScheduleFields({ ...item, quantity: qty });
                finalMeds.push({
                    medicineId: medDoc?._id || (reqMedId || null),
                    name: resolvedName,
                    saltComposition: String(item.saltComposition || medDoc?.salt_composition || '').trim(),
                    packaging: String(item.packaging || medDoc?.packaging || '').trim(),
                    strength: String(item.strength || '').trim(),
                    dose: scheduleFields.dose,
                    doseInterval: scheduleFields.doseInterval,
                    frequency: scheduleFields.frequency,
                    duration: scheduleFields.duration,
                    quantity: qty,
                    dispenseQuantity: scheduleFields.dispenseQuantity,
                    administrationTiming: scheduleFields.administrationTiming,
                    instructions: scheduleFields.instructions,
                    timeSchedule: scheduleFields.timeSchedule,
                    unitPrice: resolvedUnitPrice,
                    isAvailable: isTickedVal,
                    isTicked: isTickedVal,
                    medicineNote: itemMedicineNote
                });
            }
        }

        const tickedMeds = finalMeds.filter((m) => m.isTicked !== false && m.isAvailable !== false);
        const untickedMeds = finalMeds.filter((m) => m.isTicked === false || m.isAvailable === false);
        const totalPharmacyAmount = computePharmacyTotalAmount(finalMeds);
        const totalQuantity = tickedMeds.reduce((sum, m) => sum + Math.max(1, Number(m.quantity) || 1), 0);

        const rawTopMedicineNote = body.medicineNote !== undefined ? body.medicineNote : body.unavailableNote;
        const resolvedTopMedicineNote = rawTopMedicineNote !== undefined
            ? String(rawTopMedicineNote).trim()
            : (currentReferral.medicineNote || '');

        const allowedPharmacyStatuses = ['Sent', 'Dispensed'];
        let cleanStatus = currentReferral.status;
        if (body.status && allowedPharmacyStatuses.includes(body.status)) {
            cleanStatus = body.status;
        } else if (!cleanStatus || ['None', 'Cancelled'].includes(cleanStatus)) {
            cleanStatus = tickedMeds.length > 0 ? 'Dispensed' : 'Sent';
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

        appointment.clinicPharmacyReferral = {
            pharmacyId,
            prescriptionId: body.prescriptionId || currentReferral.prescriptionId || appointment.prescriptionId || null,
            medicines: finalMeds,
            notes: mergedNotes,
            medicineNote: resolvedTopMedicineNote,
            totalPharmacyAmount,
            paymentMode: resolvedPaymentMode,
            paymentNotemessage: resolvedPaymentNotemessage,
            paymentStatus: resolvedPaymentStatus,
            paidAt: resolvedPaidAt,
            status: cleanStatus,
            acceptanceStatus: 'Accepted',
            rejectionReason: '',
            respondedAt: currentReferral.respondedAt || now,
            sentAt: currentReferral.sentAt || now,
            sentBy: currentReferral.sentBy || appointment.doctorId || null
        };

        // Optional pharmacy bill/report upload sync
        const incomingFiles = [];
        if (req.file) incomingFiles.push(`/uploads/doctor_reports/${req.file.filename}`);
        if (Array.isArray(req.files) && req.files.length > 0) {
            req.files.forEach((f) => incomingFiles.push(`/uploads/doctor_reports/${f.filename}`));
        }
        if (incomingFiles.length > 0) {
            if (!appointment.clinicalSummary) appointment.clinicalSummary = {};
            const existingReports = Array.isArray(appointment.clinicalSummary.uploadedReports)
                ? appointment.clinicalSummary.uploadedReports
                : [];
            appointment.clinicalSummary.uploadedReports = Array.from(new Set([...existingReports, ...incomingFiles]));
        }

        await appointment.save();

        const pharmacyDisplayName = clinicPharmacy?.name || 'Clinic Pharmacy';

        Promise.allSettled([
            appointment.userId
                ? sendPushNotification(
                    appointment.userId,
                    'user',
                    'Pharmacy Medicines Updated',
                    `${pharmacyDisplayName} confirmed ${tickedMeds.length} of ${finalMeds.length} medicine(s) (Total: ₹${totalPharmacyAmount}) for #${appointment.bookingId}.`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        type: 'CLINIC_PHARMACY_MEDICINES_UPDATED'
                    }
                )
                : Promise.resolve(),
            appointment.doctorId
                ? sendPushNotification(
                    appointment.doctorId,
                    'doctor',
                    'Pharmacy Dispense Details Updated',
                    `${pharmacyDisplayName} marked ${tickedMeds.length} available & ${untickedMeds.length} unavailable medicine(s) for #${appointment.bookingId}.`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        type: 'CLINIC_PHARMACY_MEDICINES_UPDATED'
                    }
                )
                : Promise.resolve()
        ]).catch(() => {});

        return res.status(200).json({
            success: true,
            message: `Medicines, prices & payment details saved successfully for #${appointment.bookingId}.`,
            pharmacyBillingSummary: {
                totalMedicinesCount: finalMeds.length,
                availableMedicinesCount: tickedMeds.length,
                unavailableMedicinesCount: untickedMeds.length,
                totalQuantity,
                totalPharmacyAmount,
                medicineNote: appointment.clinicPharmacyReferral.medicineNote,
                paymentMode: appointment.clinicPharmacyReferral.paymentMode,
                paymentStatus: appointment.clinicPharmacyReferral.paymentStatus,
                paymentNotemessage: appointment.clinicPharmacyReferral.paymentNotemessage,
                paidAt: appointment.clinicPharmacyReferral.paidAt,
                status: appointment.clinicPharmacyReferral.status,
                acceptanceStatus: appointment.clinicPharmacyReferral.acceptanceStatus
            },
            data: {
                appointmentId: appointment._id,
                bookingId: appointment.bookingId,
                clinicPharmacyReferral: appointment.clinicPharmacyReferral
            }
        });
    } catch (error) {
        console.error('Add Or Update Clinic Pharmacy Medicines Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 14. UPDATE PHARMACY STATUS & UPLOAD BILL/DOCUMENTS (Sent / Dispensed / Cancelled)
// @route   PATCH /api/clinic/pharmacy/doctor-referrals/:appointmentId/status
// @access  Private (clinic-pharmacy )
// ==========================================
const updateClinicPharmacyStatusAndBill = async (req, res) => {
    try {
        const { clinicId, pharmacyId } = await resolvePharmacyContext(req.user);
        if (!clinicId || !pharmacyId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Pharmacy can update status.'
            });
        }

        const idQuery = buildPharmacyApptIdQuery(req.params.appointmentId || req.params.id);
        if (!idQuery) {
            return res.status(400).json({ success: false, message: 'appointmentId is required.' });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({ success: false, message: 'Appointment not found in your clinic.' });
        }

        const { status, notes } = req.body || {};
        const allowedStatuses = ['Sent', 'Dispensed', 'Cancelled'];

        if (status && !allowedStatuses.includes(status)) {
            return res.status(400).json({
                success: false,
                message: `Invalid pharmacy status. Allowed values: ${allowedStatuses.join(', ')}`
            });
        }

        if (!appointment.clinicPharmacyReferral) {
            appointment.clinicPharmacyReferral = { medicines: [] };
        }
        appointment.clinicPharmacyReferral.pharmacyId = pharmacyId;
        if (status) appointment.clinicPharmacyReferral.status = status;
        if (notes !== undefined) appointment.clinicPharmacyReferral.notes = String(notes).trim();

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
                appointment.clinicPharmacyReferral.status = 'Dispensed';
            }
        }

        await appointment.save();

        if (appointment.clinicPharmacyReferral.status === 'Dispensed') {
            Promise.allSettled([
                appointment.userId
                    ? sendPushNotification(
                        appointment.userId,
                        'user',
                        'Medicines Dispensed',
                        `Your prescribed medicines for appointment #${appointment.bookingId} have been dispensed.`,
                        { appointmentId: String(appointment._id), type: 'CLINIC_PHARMACY_DISPENSED' }
                    )
                    : Promise.resolve(),
                appointment.doctorId
                    ? sendPushNotification(
                        appointment.doctorId,
                        'doctor',
                        'Pharmacy Medicines Dispensed',
                        `Clinic Pharmacy dispensed medicines for patient #${appointment.bookingId}.`,
                        { appointmentId: String(appointment._id), type: 'CLINIC_PHARMACY_DISPENSED' }
                    )
                    : Promise.resolve()
            ]).catch(() => {});
        }

        return res.status(200).json({
            success: true,
            message: `Pharmacy status updated to '${appointment.clinicPharmacyReferral.status}'.`,
            data: {
                clinicPharmacyReferral: appointment.clinicPharmacyReferral,
                uploadedReports: appointment.clinicalSummary?.uploadedReports || []
            }
        });
    } catch (error) {
        console.error('Update Clinic Pharmacy Status Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 15. TICK / UNTICK SINGLE MEDICINE AVAILABILITY + MEDICINE NOTE (NO DELETE)
// @route   PATCH /api/clinic/pharmacy/doctor-referrals/:appointmentId/medicines/:medicineEntryId/availability
// @access  Private (clinic-pharmacy)
// ==========================================
const toggleClinicPharmacyMedicineAvailability = async (req, res) => {
    try {
        const { clinicId, pharmacyId } = await resolvePharmacyContext(req.user);
        if (!clinicId || !pharmacyId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Pharmacy can update medicine availability.'
            });
        }

        const idQuery = buildPharmacyApptIdQuery(req.params.appointmentId || req.params.id);
        const targetMedId = String(req.params.medicineEntryId || req.body?.medicineEntryId || '').trim();

        if (!idQuery || !targetMedId) {
            return res.status(400).json({
                success: false,
                message: 'appointmentId and medicineEntryId are required.'
            });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found in your clinic.'
            });
        }

        const meds = appointment.clinicPharmacyReferral?.medicines || [];
        const targetItem = meds.find(
            (m) => String(m._id) === targetMedId || String(m.medicineId) === targetMedId
        );

        if (!targetItem) {
            return res.status(404).json({
                success: false,
                message: 'Medicine entry not found on this appointment.'
            });
        }

        const nextTickState = resolveTickBoolean(
            req.body || {},
            !(targetItem.isTicked !== false && targetItem.isAvailable !== false)
        );

        targetItem.isTicked = nextTickState;
        targetItem.isAvailable = nextTickState;

        if (req.body?.medicineNote !== undefined) {
            targetItem.medicineNote = String(req.body.medicineNote).trim();
        }
        if (req.body?.overallMedicineNote !== undefined) {
            appointment.clinicPharmacyReferral.medicineNote = String(req.body.overallMedicineNote).trim();
        }
        if (req.body?.unitPrice !== undefined || req.body?.price !== undefined) {
            const p = Number(req.body.unitPrice !== undefined ? req.body.unitPrice : req.body.price);
            if (!Number.isNaN(p) && p >= 0) targetItem.unitPrice = p;
        }

        const totalPharmacyAmount = computePharmacyTotalAmount(meds);
        appointment.clinicPharmacyReferral.pharmacyId = pharmacyId;
        appointment.clinicPharmacyReferral.totalPharmacyAmount = totalPharmacyAmount;

        await appointment.save();

        const tickedCount = meds.filter((m) => m.isTicked !== false && m.isAvailable !== false).length;

        return res.status(200).json({
            success: true,
            message: `${targetItem.name} marked as ${nextTickState ? 'Available (Ticked)' : 'Not Available (Unticked)'}.`,
            pharmacyBillingSummary: {
                totalMedicinesCount: meds.length,
                availableMedicinesCount: tickedCount,
                unavailableMedicinesCount: meds.length - tickedCount,
                totalPharmacyAmount,
                medicineNote: appointment.clinicPharmacyReferral.medicineNote || '',
                status: appointment.clinicPharmacyReferral.status
            },
            data: appointment.clinicPharmacyReferral
        });
    } catch (error) {
        console.error('Toggle Clinic Pharmacy Medicine Availability Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = {
    addClinicPharmacy,
    getMyClinicPharmacies,
    getSingleClinicPharmacy,
    updateClinicPharmacy,
    toggleClinicPharmacyStatus,
    deleteClinicPharmacy,
    getClinicPharmacyTimings,
    updateClinicPharmacyTimings,

    // pharmacy doctor-referrals apis
    getClinicPharmacyDoctorReferrals,
    getClinicPharmacyDoctorReferralById,
    respondToClinicPharmacyReferral,
    addOrUpdateClinicPharmacyMedicines,
    updateClinicPharmacyStatusAndBill,
    getClinicPharmacyMedicinesCatalog,
    toggleClinicPharmacyMedicineAvailability

};