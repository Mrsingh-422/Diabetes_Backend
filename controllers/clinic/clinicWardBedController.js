// controllers/clinic/clinicWardBedController.js
const Ward = require('../../models/Ward');
const Bed = require('../../models/Bed');
const Appointment = require('../../models/Appointment');
const Doctor = require('../../models/Doctor');
const Clinic = require('../../models/Clinic');
const { syncClinicWardAndBedCapacity } = require('../../utils/opdTokenHelper');
const moment = require('moment');
const mongoose = require('mongoose');

// Helper: Short prefix generator (e.g., "Daycare Ward" -> "DW", "Observation" -> "O")
const getShortName = (name) => {
    return name
        .split(' ')
        .map(word => word[0])
        .join('')
        .toUpperCase();
};

// ==========================================
// 1. CREATE WARD UNIT & AUTO-GENERATE BEDS
// Endpoint: POST /api/clinic/wards/create
// ==========================================
const createClinicWardUnit = async (req, res) => {
    try {
        const clinicId = req.user.id;
        const { name, type = 'Daycare', totalBeds, pricePerDay = 500 } = req.body;

        if (!name || !totalBeds || Number(totalBeds) < 1) {
            return res.status(400).json({
                success: false,
                message: "Ward name and valid totalBeds count are required."
            });
        }

        const count = Number(totalBeds);
        const price = Number(pricePerDay);

        // 1. Create Ward document
        const ward = await Ward.create({
            clinicId,
            name,
            type, // 'General', 'Daycare', 'Observation', 'ICU', 'Private Room', 'Semi-Private'
            totalBeds: count,
            availableBeds: count,
            pricePerDay: price
        });

        // 2. Auto-generate individual Bed units (e.g. DW-01, DW-02)
        const shortName = getShortName(name);
        const bedData = [];
        for (let i = 1; i <= count; i++) {
            bedData.push({
                clinicId,
                wardId: ward._id,
                bedNumber: `${shortName}-${i.toString().padStart(2, '0')}`,
                status: 'Available',
                pricePerDay: price
            });
        }

        const beds = await Bed.insertMany(bedData);

        res.status(201).json({
            success: true,
            message: `Ward '${name}' created with ${count} beds generated successfully.`,
            data: {
                ward,
                bedsGeneratedCount: beds.length
            }
        });

    } catch (error) {
        console.error("Create Clinic Ward Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 🏥 2. GET CLINIC WARDS (Real-Time Counts Directly From Bed Collection + Auto-Release Sync)
// Endpoint: GET /api/clinic/wards/list
// ==========================================
const getClinicWards = async (req, res) => {
    try {
        const clinicId = req.params.clinicId || req.user.id;

        // 1. Auto-release any expired 10/20/30-min holds and sync Ward counts first
        await syncClinicWardAndBedCapacity(clinicId);

        // 2. Fetch all wards and all beds for this clinic directly from DB
        const [wards, allBeds] = await Promise.all([
            Ward.find({ clinicId }).sort({ createdAt: -1 }).lean(),
            Bed.find({ clinicId }).lean()
        ]);

        // 3. Calculate real-time Available, Occupied, Reserved (On Hold), and Maintenance counts per ward
        const updatedWards = wards.map((ward) => {
            const wardBeds = allBeds.filter(
                (bed) => String(bed.wardId) === String(ward._id)
            );

            const totalBeds = wardBeds.length > 0 ? wardBeds.length : (ward.totalBeds || 0);
            const occupiedCount = wardBeds.filter((b) => b.status === 'Occupied').length;
            const reservedCount = wardBeds.filter((b) => b.status === 'Reserved').length;
            const maintenanceCount = wardBeds.filter((b) => b.status === 'Maintenance').length;
            const availableBedsCount = wardBeds.length > 0
                ? wardBeds.filter((b) => b.status === 'Available').length
                : Math.max(0, totalBeds - occupiedCount - reservedCount - maintenanceCount);

            return {
                ...ward,
                totalBeds,
                availableBeds: availableBedsCount,
                occupiedBeds: occupiedCount,
                reservedBeds: reservedCount,
                maintenanceBeds: maintenanceCount,
                availabilityText: `${availableBedsCount} of ${totalBeds} Free`,
                statusSummaryText: `${occupiedCount} Occupied • ${reservedCount} On Hold • ${availableBedsCount} Free`
            };
        });

        res.json({
            success: true,
            count: updatedWards.length,
            data: updatedWards
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 🛏️ 3. GET BEDS IN CLINIC WARD (Distinguishes Available / Reserved Hold / Occupied + Live Occupant & Timer)
// Endpoint: GET /api/clinic/wards/:wardId/beds
// ==========================================
const getBedsInClinicWard = async (req, res) => {
    try {
        const { wardId } = req.params;
        const clinicId = req.user?.id || req.params.clinicId;
        const { startDate, endDate } = req.query;

        if (!mongoose.Types.ObjectId.isValid(wardId)) {
            return res.status(400).json({ success: false, message: `Invalid Ward ID format: '${wardId}'` });
        }

        // 1. Fetch Ward Details
        const ward = await Ward.findById(wardId).lean();
        if (!ward) {
            return res.status(404).json({ success: false, message: "Ward not found." });
        }

        const resolvedClinicId = clinicId || ward.clinicId;

        // 2. Auto-release expired holds before reading Bed grid
        await syncClinicWardAndBedCapacity(resolvedClinicId, wardId);

        // 3. Fetch Beds directly from Bed Collection
        const beds = await Bed.find({ wardId }).sort({ bedNumber: 1 }).lean();

        const start = startDate ? moment(startDate).startOf('day').toDate() : moment().startOf('day').toDate();
        const end = endDate ? moment(endDate).endOf('day').toDate() : moment(start).endOf('day').toDate();

        // 4. Fetch Active / Held Appointments for these beds
        const activeAppointments = await Appointment.find({
            bedId: { $in: beds.map((b) => b._id) },
            status: { $in: ['Confirmed', 'In-Progress', 'Admitted', 'Pending', 'Clinic-Pending', 'Discharge-Pending'] },
            $or: [
                { startDate: { $lte: end }, endDate: { $gte: start } },
                { status: { $in: ['Confirmed', 'In-Progress', 'Admitted', 'Clinic-Pending'] } }
            ]
        })
            .select('bedId bedNumber bookingId status paymentStatus totalAmount admissionHoldExpiresAt admissionHoldMinutes patients userId doctorId startDate endDate consultationType bookingType bookingReason')
            .populate('userId', 'name phone email profilePic')
            .populate('doctorId', 'name speciality cabinNumber')
            .sort({ updatedAt: -1 })
            .lean();

        const appointmentMap = {};
        activeAppointments.forEach((appt) => {
            if (appt.bedId && !appointmentMap[appt.bedId.toString()]) {
                appointmentMap[appt.bedId.toString()] = appt;
            }
        });

        const now = new Date();

        // 5. STATUS & OCCUPANT MAPPING
        const bedsList = beds.map((bed) => {
            const activeAppt = appointmentMap[bed._id.toString()] || null;
            const isPendingHoldAppt = Boolean(
                activeAppt &&
                activeAppt.status === 'Clinic-Pending' &&
                activeAppt.paymentStatus === 'Pending'
            );

            let finalStatus = 'Available';
            if (bed.status === 'Maintenance') {
                finalStatus = 'Maintenance';
            } else if (bed.status === 'Reserved' || isPendingHoldAppt) {
                finalStatus = 'Reserved';
            } else if (bed.status === 'Occupied' || activeAppt) {
                finalStatus = 'Occupied';
            } else {
                finalStatus = 'Available';
            }

            // Hold countdown details if Reserved
            const holdExpiresAt = finalStatus === 'Reserved'
                ? (activeAppt?.admissionHoldExpiresAt || bed.holdExpiresAt || null)
                : null;
            const remainingSeconds = holdExpiresAt
                ? Math.max(0, Math.floor((new Date(holdExpiresAt).getTime() - now.getTime()) / 1000))
                : 0;

            let occupantInfo = null;
            if (activeAppt) {
                const mainPatient = (activeAppt.patients && activeAppt.patients[0]) || {};

                let resolvedPatientName = mainPatient.patientName || activeAppt.userId?.name || "Patient";
                const pNameLower = (mainPatient.patientName || "").trim().toLowerCase();
                const pRelLower = (mainPatient.relation || "").trim().toLowerCase();

                const isSelfPlaceholder = pNameLower.includes("myself") || pNameLower === "self" || pRelLower === "self";
                if (isSelfPlaceholder && activeAppt.userId?.name) {
                    resolvedPatientName = activeAppt.userId.name;
                }

                occupantInfo = {
                    appointmentId: activeAppt._id,
                    bookingId: activeAppt.bookingId,
                    patientName: resolvedPatientName,
                    phone: activeAppt.userId?.phone || "",
                    age: mainPatient.patientAge || null,
                    gender: mainPatient.gender || "Male",
                    relation: mainPatient.relation || "Self",
                    reasonForVisit: mainPatient.reasonForVisit || activeAppt.bookingReason || "",
                    doctorName: activeAppt.doctorId?.name || null,
                    doctorSpeciality: activeAppt.doctorId?.speciality || null,
                    startDate: activeAppt.startDate,
                    endDate: activeAppt.endDate,
                    appointmentStatus: activeAppt.status,
                    paymentStatus: activeAppt.paymentStatus || "Pending",
                    depositPayable: activeAppt.totalAmount || 0,
                    bookingType: activeAppt.bookingType || "Admission",
                    isHoldActive: finalStatus === 'Reserved',
                    holdExpiresAt,
                    remainingSeconds,
                    formattedRemainingTime: holdExpiresAt
                        ? `${Math.floor(remainingSeconds / 60)}m ${remainingSeconds % 60}s`
                        : null
                };
            }

            return {
                _id: bed._id,
                bedId: bed._id,
                bedNumber: bed.bedNumber,
                pricePerDay: bed.pricePerDay || ward.pricePerDay || 600,
                dailyCharge: bed.pricePerDay || ward.pricePerDay || 600,
                isVentilatorAvailable: Boolean(bed.isVentilatorAvailable),
                status: finalStatus,
                isAvailable: finalStatus === 'Available',
                isOccupied: finalStatus === 'Occupied',
                isReserved: finalStatus === 'Reserved',
                isMaintenance: finalStatus === 'Maintenance',
                holdExpiresAt,
                remainingSeconds,
                occupantInfo
            };
        });

        res.json({
            success: true,
            data: {
                _id: ward._id,
                wardId: ward._id,
                name: ward.name,
                wardName: ward.name,
                type: ward.type,
                wardType: ward.type,
                pricePerDay: ward.pricePerDay || 600,
                availableBedsCount: bedsList.filter((b) => b.isAvailable).length,
                occupiedBedsCount: bedsList.filter((b) => b.isOccupied).length,
                reservedBedsCount: bedsList.filter((b) => b.isReserved).length,
                maintenanceBedsCount: bedsList.filter((b) => b.isMaintenance).length,
                totalBedsCount: bedsList.length,
                beds: bedsList
            }
        });

    } catch (error) {
        console.error("Get Beds in Ward Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 4. UPDATE WARD DETAILS (Name, Type, Active Status)
// Endpoint: PUT /api/clinic/wards/update/:wardId
// ==========================================
const updateClinicWardInfo = async (req, res) => {
    try {
        const { wardId } = req.params;
        const clinicId = req.user.id;
        const { name, type, isActive, pricePerDay } = req.body;

        const updatePayload = {};
        if (name) updatePayload.name = name;
        if (type) updatePayload.type = type;
        if (typeof isActive !== 'undefined') updatePayload.isActive = isActive;
        if (pricePerDay !== undefined) updatePayload.pricePerDay = Number(pricePerDay);

        const ward = await Ward.findOneAndUpdate(
            { _id: wardId, clinicId },
            { $set: updatePayload },
            { new: true }
        );

        if (!ward) {
            return res.status(404).json({ success: false, message: "Ward not found or unauthorized." });
        }

        res.json({
            success: true,
            message: "Ward information updated successfully.",
            data: ward
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 5. BULK ADD / REMOVE BEDS IN A WARD
// Endpoint: PUT /api/clinic/wards/update-beds
// ==========================================
const updateClinicWardBeds = async (req, res) => {
    try {
        const clinicId = req.user.id;
        const { wardId, action, bedCount, pricePerDay } = req.body;

        const ward = await Ward.findOne({ _id: wardId, clinicId });
        if (!ward) {
            return res.status(404).json({ success: false, message: "Ward not found." });
        }

        const count = Number(bedCount);
        if (!count || count <= 0) {
            return res.status(400).json({ success: false, message: "Valid bedCount is required." });
        }

        if (action === 'add') {
            const currentTotal = ward.totalBeds;
            const shortName = getShortName(ward.name);
            const bedPrice = pricePerDay ? Number(pricePerDay) : (ward.pricePerDay || 500);
            const bedData = [];

            for (let i = 1; i <= count; i++) {
                bedData.push({
                    clinicId,
                    wardId: ward._id,
                    bedNumber: `${shortName}-${(currentTotal + i).toString().padStart(2, '0')}`,
                    status: 'Available',
                    pricePerDay: bedPrice
                });
            }

            await Bed.insertMany(bedData);
            ward.totalBeds += count;
            ward.availableBeds += count;

        } else if (action === 'remove') {
            // Only remove available beds (LIFO order)
            const removableBeds = await Bed.find({ wardId, clinicId, status: 'Available' })
                .sort({ createdAt: -1 })
                .limit(count);

            if (removableBeds.length < count) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot remove ${count} beds. Only ${removableBeds.length} available (unoccupied) beds found.`
                });
            }

            const idsToRemove = removableBeds.map(b => b._id);
            await Bed.deleteMany({ _id: { $in: idsToRemove } });

            ward.totalBeds -= count;
            ward.availableBeds -= count;
        } else {
            return res.status(400).json({ success: false, message: "Invalid action. Expected 'add' or 'remove'." });
        }

        await ward.save();

        res.json({
            success: true,
            message: `Successfully ${action === 'add' ? 'added' : 'removed'} ${count} beds in ward '${ward.name}'.`,
            data: ward
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 6. DELETE SPECIFIC EMPTY BED
// Endpoint: DELETE /api/clinic/wards/bed/:bedId
// ==========================================
const deleteSpecificClinicBed = async (req, res) => {
    try {
        const { bedId } = req.params;
        const clinicId = req.user.id;

        const bed = await Bed.findOne({ _id: bedId, clinicId });
        if (!bed) {
            return res.status(404).json({ success: false, message: "Bed not found." });
        }

        // Occupied bed cannot be deleted
        if (bed.status !== 'Available') {
            return res.status(400).json({
                success: false,
                message: "Cannot delete an occupied or maintenance bed."
            });
        }

        const wardId = bed.wardId;
        await Bed.findByIdAndDelete(bedId);

        // Sync Ward capacity counts
        await Ward.findOneAndUpdate(
            { _id: wardId, clinicId },
            { $inc: { totalBeds: -1, availableBeds: -1 } }
        );

        res.json({
            success: true,
            message: "Bed unit removed and ward capacity synchronized."
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 7. DELETE ENTIRE WARD (If no beds occupied)
// Endpoint: DELETE /api/clinic/wards/delete/:wardId
// ==========================================
const deleteClinicWard = async (req, res) => {
    try {
        const { wardId } = req.params;
        const clinicId = req.user.id;

        // Check if any bed in this ward is occupied or in maintenance
        const occupiedBed = await Bed.findOne({
            wardId,
            clinicId,
            status: { $ne: 'Available' }
        });

        if (occupiedBed) {
            return res.status(400).json({
                success: false,
                message: "Cannot delete ward while beds are occupied or reserved."
            });
        }

        // Delete all child beds first, then delete ward
        await Bed.deleteMany({ wardId, clinicId });
        await Ward.findOneAndDelete({ _id: wardId, clinicId });

        res.json({
            success: true,
            message: "Ward and its associated bed units deleted successfully."
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 8. UPDATE INDIVIDUAL BED STATUS (Supports 'Reserved')
// Endpoint: PATCH /api/clinic/wards/bed/status
// ==========================================
const updateClinicBedStatus = async (req, res) => {
    try {
        const { bedId, status } = req.body; // 'Available' | 'Occupied' | 'Reserved' | 'Maintenance'
        const clinicId = req.user.id;

        const allowedStatuses = ['Available', 'Occupied', 'Reserved', 'Maintenance'];
        if (!allowedStatuses.includes(status)) {
            return res.status(400).json({
                success: false,
                message: `Invalid status. Allowed values: ${allowedStatuses.join(', ')}`
            });
        }

        const bed = await Bed.findOne({ _id: bedId, clinicId });
        if (!bed) {
            return res.status(404).json({ success: false, message: "Bed unit not found." });
        }

        const oldStatus = bed.status;
        bed.status = status;
        await bed.save();

        // 🔄 Sync Ward Available Beds Counter
        const wasBusy = (oldStatus === 'Occupied' || oldStatus === 'Reserved' || oldStatus === 'Maintenance');
        const isBusyNow = (status === 'Occupied' || status === 'Reserved' || status === 'Maintenance');

        if (!wasBusy && isBusyNow) {
            // Available se busy hua toh -1
            await Ward.findByIdAndUpdate(bed.wardId, { $inc: { availableBeds: -1 } });
        } else if (wasBusy && status === 'Available') {
            // Wapas Available hua toh +1
            await Ward.findByIdAndUpdate(bed.wardId, { $inc: { availableBeds: 1 } });
        }

        res.json({
            success: true,
            message: `Bed ${bed.bedNumber} status updated to ${status}.`,
            data: bed
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 9. ADMIT PATIENT TO BED (Daycare / Admission Desk)
// Endpoint: POST /api/clinic/wards/admit-patient
// ==========================================
const admitPatientToClinicBed = async (req, res) => {
    try {
        const clinicId = req.user.id;
        const { appointmentId, bedId, startDate, endDate } = req.body;

        // 1. Fetch Target Bed
        const bed = await Bed.findOne({ _id: bedId, clinicId });
        if (!bed) {
            return res.status(404).json({ success: false, message: "Selected Bed unit not found." });
        }

        if (bed.status === 'Maintenance') {
            return res.status(400).json({ success: false, message: "Selected bed is currently under maintenance." });
        }

        // 2. Fetch Target Appointment
        const appointment = await Appointment.findOne({ _id: appointmentId, clinicId });
        if (!appointment) {
            return res.status(404).json({ success: false, message: "Patient appointment record not found." });
        }

        const start = startDate ? moment(startDate).startOf('day').toDate() : (appointment.startDate || moment().startOf('day').toDate());
        const end = endDate ? moment(endDate).endOf('day').toDate() : (appointment.endDate || moment().add(1, 'days').endOf('day').toDate());

        // 3. Strict Overlap / Double-Booking Check
        const isAlreadyBooked = await Appointment.findOne({
            _id: { $ne: appointmentId },
            clinicId,
            bedId: bedId,
            status: { $in: ['Confirmed', 'In-Progress', 'Clinic-Pending', 'Discharge-Pending'] },
            $and: [
                { startDate: { $lte: end } },
                { endDate: { $gte: start } }
            ]
        });

        if (isAlreadyBooked) {
            return res.status(400).json({
                success: false,
                message: "Selected bed is already occupied during requested dates. Please pick another bed."
            });
        }

        // 4. Update Bed physical status to Occupied
        bed.status = 'Occupied';
        bed.currentAppointmentId = appointment._id;
        await bed.save();

        // 5. Update Ward available count
        const ward = await Ward.findById(bed.wardId);
        if (ward && ward.availableBeds > 0) {
            ward.availableBeds -= 1;
            await ward.save();
        }

        // 6. Update Appointment details
        appointment.bedId = bedId;
        appointment.bedNumber = bed.bedNumber;
        appointment.wardName = ward ? ward.name : appointment.wardName;
        appointment.startDate = start;
        appointment.endDate = end;
        appointment.bookingType = 'Admission';
        appointment.status = 'In-Progress'; // Physical check-in

        await appointment.save();

        res.json({
            success: true,
            message: `Patient successfully admitted to ${ward ? ward.name : 'Ward'} - Bed ${bed.bedNumber}.`,
            data: appointment
        });

    } catch (error) {
        console.error("Admit Patient to Clinic Bed Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 10. ASSIGN DOCTOR TO ADMISSION / APPOINTMENT
// Endpoint: POST /api/clinic/wards/assign-doctor
// ==========================================
const assignDoctorToClinicAdmission = async (req, res) => {
    try {
        const clinicId = req.user.id;
        const { appointmentId, doctorId } = req.body;

        const doctor = await Doctor.findOne({ _id: doctorId, clinicId });
        if (!doctor) {
            return res.status(404).json({ success: false, message: "Selected doctor not found in your clinic directory." });
        }

        const appointment = await Appointment.findOne({ _id: appointmentId, clinicId });
        if (!appointment) {
            return res.status(404).json({ success: false, message: "Appointment record not found." });
        }

        appointment.doctorId = doctorId;
        appointment.status = 'Confirmed';
        await appointment.save();

        res.json({
            success: true,
            message: `Dr. ${doctor.name} assigned & admission/appointment confirmed.`,
            data: appointment
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 11. GET ALL CLINIC ADMISSIONS / DAYCARE PATIENTS (Auto-Syncs Expired Holds First)
// Endpoint: GET /api/clinic/wards/admissions/all
// ==========================================
const getAllClinicAdmissions = async (req, res) => {
    try {
        const clinicId = req.user.id;
        const { status, bedBookingType } = req.query;

        await syncClinicWardAndBedCapacity(clinicId);

        let query = {
            clinicId,
            bookingType: { $in: ['Admission', 'Daycare'] }
        };

        if (status) query.status = status;
        if (bedBookingType) query.bedBookingType = bedBookingType;

        const admissions = await Appointment.find(query)
            .populate('userId', 'name phone profilePic age gender')
            .populate('doctorId', 'name speciality profileImage')
            .populate({
                path: 'bedId',
                select: 'bedNumber pricePerDay status isVentilatorAvailable holdExpiresAt',
                populate: { path: 'wardId', select: 'name type' }
            })
            .sort({ createdAt: -1 });

        res.json({
            success: true,
            count: admissions.length,
            data: admissions
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 12. GET CLINIC BED HOLD DURATION CONFIG (10 / 20 / 30 Mins)
// @route   GET /api/clinic/wards/bed-hold-config
// ==========================================
const getClinicBedHoldConfig = async (req, res) => {
    try {
        const clinic = await Clinic.findById(req.user.id)
            .select('name clinicName bedHoldDurationMinutes')
            .lean();

        if (!clinic) {
            return res.status(404).json({ success: false, message: "Clinic not found." });
        }

        return res.status(200).json({
            success: true,
            data: {
                clinicId: clinic._id,
                clinicName: clinic.clinicName || clinic.name,
                bedHoldDurationMinutes: Number(clinic.bedHoldDurationMinutes || 30)
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 13. SET / UPDATE CLINIC BED HOLD DURATION (e.g. 10, 20, or 30 Mins)
// @route   PUT /api/clinic/wards/bed-hold-config
// ==========================================
const updateClinicBedHoldConfig = async (req, res) => {
    try {
        const { bedHoldDurationMinutes } = req.body || {};
        const mins = parseInt(bedHoldDurationMinutes, 10);

        if (!mins || mins < 5 || mins > 180) {
            return res.status(400).json({
                success: false,
                message: "bedHoldDurationMinutes must be between 5 and 180 minutes (e.g. 10, 20, or 30)."
            });
        }

        const updatedClinic = await Clinic.findByIdAndUpdate(
            req.user.id,
            { $set: { bedHoldDurationMinutes: mins } },
            { new: true }
        )
            .select('name clinicName bedHoldDurationMinutes')
            .lean();

        return res.status(200).json({
            success: true,
            message: `Clinic bed hold duration updated to ${mins} minutes.`,
            data: updatedClinic
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};
module.exports = {
    createClinicWardUnit,
    getClinicWards,
    getBedsInClinicWard,
    updateClinicWardInfo,
    updateClinicWardBeds,
    deleteSpecificClinicBed,
    deleteClinicWard,
    updateClinicBedStatus,
    admitPatientToClinicBed,
    assignDoctorToClinicAdmission,
    getAllClinicAdmissions,
    getClinicBedHoldConfig,
    updateClinicBedHoldConfig
};