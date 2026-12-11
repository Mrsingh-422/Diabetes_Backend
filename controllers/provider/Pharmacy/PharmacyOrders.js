// /provider/Pharmacy/PharmacyOrders.js
const PharmacyBooking = require('../../../models/PharmacyBooking');

const Driver = require('../../../models/Driver');
const PharmacyPrescriptionRequest = require("../../../models/PharmacyPrescriptionRequest");
const mongoose = require('mongoose');
const Medicine = require('../../../models/Medicine');
const moment = require('moment');
const Wallet = require('../../../models/Wallet');
const HsnMaster = require('../../../models/HsnMaster'); 
const MedicineInventory = require('../../../models/MedicineInventory');
const { sendPushNotification } = require('../../../utils/notification');

// 🔢 Helper: Indian Currency Number to Words Converter
const numberToWordsIndian = (num) => {
    if (!num || isNaN(num) || num <= 0) return "RUPEES ZERO ONLY";
    const a = ['', 'One ', 'Two ', 'Three ', 'Four ', 'Five ', 'Six ', 'Seven ', 'Eight ', 'Nine ', 'Ten ', 'Eleven ', 'Twelve ', 'Thirteen ', 'Fourteen ', 'Fifteen ', 'Sixteen ', 'Seventeen ', 'Eighteen ', 'Nineteen '];
    const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

    const inWords = (n) => {
        if (n === 0) return '';
        let str = '';
        if (n >= 10000000) { str += inWords(Math.floor(n / 10000000)) + 'Crore '; n %= 10000000; }
        if (n >= 100000) { str += inWords(Math.floor(n / 100000)) + 'Lakh '; n %= 100000; }
        if (n >= 1000) { str += inWords(Math.floor(n / 1000)) + 'Thousand '; n %= 1000; }
        if (n >= 100) { str += inWords(Math.floor(n / 100)) + 'Hundred '; n %= 100; }
        if (n > 0) {
            if (n < 20) str += a[n];
            else str += b[Math.floor(n / 10)] + ' ' + a[n % 10];
        }
        return str;
    };

    const rupees = Math.floor(num);
    const paise = Math.round((num - rupees) * 100);
    let result = 'RUPEES ' + inWords(rupees).trim();
    if (paise > 0) result += ' AND ' + inWords(paise).trim() + ' PAISE';
    return (result + ' ONLY').toUpperCase();
};


// NEW: GET PHARMACY DASHBOARD STATS
// Endpoint: GET /provider/pharmacy/orders/dashboard-stats

const getPharmacyDashboardStats = async (req, res) => {
    try {
        const pharmacyId = req.user.id;

        const stats = await PharmacyBooking.aggregate([
            { $match: { pharmacyId: new mongoose.Types.ObjectId(pharmacyId) } },
            {
                $group: {
                    _id: null,
                    pendingRequests: { $sum: { $cond: [{ $in: ["$status", ["Placed", "Pending"]] }, 1, 0] } },
                    priorityRequests: { 
                        $sum: { 
                            $cond: [
                                { 
                                    $and: [
                                        { $in: ["$status", ["Placed", "Pending"]] }, 
                                        { $gt: ["$billSummary.rapidDeliveryCharge", 0] }
                                    ] 
                                }, 
                                1, 
                                0
                            ] 
                        } 
                    },
                    activeOrders: { $sum: { $cond: [{ $in: ["$status", ["Packed", "Shipped", "Accepted", "OutForDelivery"]] }, 1, 0] } },
                    completedOrders: { $sum: { $cond: [{ $in: ["$status", ["Delivered", "Completed"]] }, 1, 0] } },
                    totalEarnings: { $sum: { $cond: [{ $in: ["$status", ["Delivered", "Completed"]] }, "$billSummary.totalAmount", 0] } },
                    
                    // 🚨 2. NEW: Pending Returns Badge Counter
                    pendingReturns: { $sum: { $cond: [{ $eq: ["$returnDetails.status", "Requested"] }, 1, 0] } }
                }
            }
        ]);

        const wallet = await Wallet.findOne({ vendorId: pharmacyId });

        const result = stats[0] || {
            pendingRequests: 0,
            priorityRequests: 0,
            activeOrders: 0,
            completedOrders: 0,
            totalEarnings: 0,
            pendingReturns: 0
        };

        res.json({
            success: true,
            data: {
                pendingRequests: result.pendingRequests,
                priorityRequests: result.priorityRequests,
                activeOrders: result.activeOrders,
                completedOrders: result.completedOrders,
                totalEarnings: result.totalEarnings,
                walletBalance: wallet?.balance || 0,
                pendingReturns: result.pendingReturns 
            }
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 1. GET NORMAL PHARMACY ORDERS (Excludes Rapid & Excludes Prescription Orders)
// Endpoint: GET /provider/pharmacy/orders/list
// =========================================================================
const getPharmacyOrders = async (req, res) => {
    try {
        const { status, returnStatus, page = 1, limit = 20 } = req.query; 
        const skip = (parseInt(page) - 1) * parseInt(limit);
        const limitVal = parseInt(limit);

        // 🌟 STRICT QUERY: Rapid aur Prescription (Rx) dono orders ko filter out kar diya gaya hai
        let matchQuery = { 
            pharmacyId: new mongoose.Types.ObjectId(req.user.id),
            isRapid: { $ne: true },               // 👈 Excludes Rapid Express orders
            orderType: { $ne: 'Prescription' }     // 👈 Excludes Rx Prescription orders (Only General Orders)
        };
        
        if (status) matchQuery.status = status;

        if (returnStatus) {
            if (returnStatus === 'All') {
                matchQuery['returnDetails.status'] = { $ne: 'None' };
            } else {
                matchQuery['returnDetails.status'] = returnStatus;
            }
        }

        const total = await PharmacyBooking.countDocuments(matchQuery);

        // Sorting: Active orders top par, Delivered orders sabse last mein
        const pipeline = [
            { $match: matchQuery },
            {
                $addFields: {
                    deliveryPriority: {
                        $cond: {
                            if: { $in: ["$status", ["Delivered", "Completed"]] },
                            then: 1, // 1 = Delivered (Pushed to bottom)
                            else: 0  // 0 = Active/Placed/Packed/Shipped (Top)
                        }
                    }
                }
            },
            {
                $sort: {
                    deliveryPriority: 1, // Active orders pehle, Delivered sabse last mein
                    createdAt: -1        // Newest orders pehle
                }
            },
            { $skip: skip },
            { $limit: limitVal }
        ];

        let orders = await PharmacyBooking.aggregate(pipeline);
        orders = await PharmacyBooking.populate(orders, [
            { path: 'userId', select: 'name phone' },
            { path: 'driverId', select: 'name phone vehicleNumber' }
        ]);

        const trimmedOrders = orders.map(order => ({
            _id: order._id,
            orderId: order.orderId,
            orderType: order.orderType || 'General',
            status: order.status,
            deliveryStatus: order.deliveryStatus,
            isRapid: false,
            customer: {
                id: order.userId?._id || null,
                name: order.userId?.name || order.address?.name || "Customer",
                phone: order.userId?.phone || order.address?.phone || ""
            },
            timing: {
                appointmentDate: order.appointmentDate,
                appointmentTime: order.appointmentTime || "Standard Delivery (3 Hours)"
            },
            deliveryCity: order.address?.city || "",
            paymentMethod: order.paymentMethod,
            paymentStatus: order.paymentStatus,
            totalAmount: order.billSummary?.totalAmount || 0,
            itemsCount: order.items?.length || 0,
            itemsSummary: (order.items || []).map(i => ({
                name: i.name,
                quantity: i.quantity,
                price: i.price
            })),
            assignedDriver: order.driverId ? {
                id: order.driverId._id,
                name: order.driverId.name,
                phone: order.driverId.phone,
                vehicleNumber: order.driverId.vehicleNumber
            } : null,
            createdAt: order.createdAt,
            isReturnRequested: order.returnDetails && order.returnDetails.status === 'Requested'
        }));

        res.json({ 
            success: true, 
            total,
            count: trimmedOrders.length,
            currentPage: parseInt(page),
            totalPages: Math.ceil(total / limitVal),
            data: trimmedOrders 
        });
    } catch (error) { 
        console.error("getPharmacyOrders Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// =========================================================================
// 2. GET RAPID ORDERS (Active on Top, Delivered at the Bottom)
// Endpoint: GET /provider/pharmacy/orders/rapid-list
// =========================================================================
const getPharmacyRapidOrders = async (req, res) => {
    try {
        const { orderType, status, returnStatus, page = 1, limit = 20 } = req.query; 
        const skip = (parseInt(page) - 1) * parseInt(limit);
        const limitVal = parseInt(limit);

        let matchQuery = { 
            pharmacyId: new mongoose.Types.ObjectId(req.user.id),
            isRapid: true // Strictly Rapid Orders
        };
        
        if (orderType) matchQuery.orderType = orderType;
        if (status) matchQuery.status = status;

        if (returnStatus) {
            if (returnStatus === 'All') {
                matchQuery['returnDetails.status'] = { $ne: 'None' };
            } else {
                matchQuery['returnDetails.status'] = returnStatus;
            }
        }

        const total = await PharmacyBooking.countDocuments(matchQuery);

        // 🌟 AGGREGATION: Active Rapid Orders Top par, Delivered Rapid Orders Sabse Last mein
        const pipeline = [
            { $match: matchQuery },
            {
                $addFields: {
                    deliveryPriority: {
                        $cond: {
                            if: { $in: ["$status", ["Delivered", "Completed"]] },
                            then: 1, // 1 = Delivered (Pushed to bottom)
                            else: 0  // 0 = Active/Pending Rapid Orders (Top)
                        }
                    }
                }
            },
            {
                $sort: {
                    deliveryPriority: 1, // Active orders pehle, Delivered orders sabse last
                    createdAt: -1        // Latest orders pehle
                }
            },
            { $skip: skip },
            { $limit: limitVal }
        ];

        let rapidOrders = await PharmacyBooking.aggregate(pipeline);
        rapidOrders = await PharmacyBooking.populate(rapidOrders, [
            { path: 'userId', select: 'name phone' },
            { path: 'driverId', select: 'name phone vehicleNumber' }
        ]);

        const trimmedRapidOrders = rapidOrders.map(order => ({
            _id: order._id,
            orderId: order.orderId,
            orderType: order.orderType || 'General',
            status: order.status,
            deliveryStatus: order.deliveryStatus,
            isRapid: true,
            isRapidOrder: true,
            customer: {
                id: order.userId?._id || null,
                name: order.userId?.name || order.address?.name || "Customer",
                phone: order.userId?.phone || order.address?.phone || ""
            },
            timing: {
                appointmentDate: order.appointmentDate,
                appointmentTime: order.appointmentTime || "Immediate (1 Hour Express)"
            },
            deliveryCity: order.address?.city || "",
            paymentMethod: order.paymentMethod,
            paymentStatus: order.paymentStatus,
            totalAmount: order.billSummary?.totalAmount || 0,
            rapidCharge: order.billSummary?.rapidDeliveryCharge || 0,
            itemsCount: order.items?.length || 0,
            itemsSummary: (order.items || []).map(i => ({
                name: i.name,
                quantity: i.quantity,
                price: i.price
            })),
            assignedDriver: order.driverId ? {
                id: order.driverId._id,
                name: order.driverId.name,
                phone: order.driverId.phone,
                vehicleNumber: order.driverId.vehicleNumber
            } : null,
            createdAt: order.createdAt,
            isReturnRequested: order.returnDetails && order.returnDetails.status === 'Requested'
        }));

        res.json({ 
            success: true, 
            total,
            count: trimmedRapidOrders.length,
            currentPage: parseInt(page),
            totalPages: Math.ceil(total / limitVal),
            data: trimmedRapidOrders 
        });
    } catch (error) { 
        console.error("getPharmacyRapidOrders Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// =========================================================================
// GET COMPLETE PHARMACY ORDER DETAILS (Vendor View)
// Endpoint: GET /provider/pharmacy/orders/details/:orderId
// =========================================================================
const getPharmacyOrderDetails = async (req, res) => {
    try {
        const { orderId } = req.params;
        const pharmacyId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = {
            pharmacyId,
            $or: [
                { _id: isObjectId ? new mongoose.Types.ObjectId(orderId) : new mongoose.Types.ObjectId() },
                { orderId: String(orderId).trim() }
            ]
        };

        const order = await PharmacyBooking.findOne(query)
            .populate('userId', 'name phone email profilePic gender age dob')
            .populate('driverId', 'name phone vehicleNumber vehicleType profilePic status location')
            .populate({
                path: 'items.comboOfferId',
                select: 'campaignDisplayName buyQty getFreeQty'
            })
            .lean();

        if (!order) {
            return res.status(404).json({
                success: false,
                message: "Order details not found or unauthorized access."
            });
        }

        res.json({
            success: true,
            data: {
                _id: order._id,
                orderId: order.orderId,
                orderType: order.orderType || 'General',
                status: order.status,
                deliveryStatus: order.deliveryStatus,
                isRapid: order.isRapid || false,
                collectionType: order.collectionType,
                appointmentDate: order.appointmentDate,
                appointmentTime: order.appointmentTime,
                deliveryOTP: order.deliveryOTP || null,
                anyIntruction: order.anyIntruction || "", // 👈 Pharmacist can read customer note

                customer: order.userId ? {
                    id: order.userId._id,
                    name: order.userId.name,
                    phone: order.userId.phone,
                    email: order.userId.email,
                    gender: order.userId.gender,
                    age: order.userId.age || null
                } : null,

                deliveryAddress: order.address,
                billSummary: order.billSummary,
                paymentMethod: order.paymentMethod,
                paymentStatus: order.paymentStatus,
                paymentDetails: order.paymentDetails,

                itemsCount: order.items?.length || 0,
                items: order.items,
                prescriptionImages: order.prescriptionImages || [],

                assignedDriver: order.driverId ? {
                    id: order.driverId._id,
                    name: order.driverId.name,
                    phone: order.driverId.phone,
                    vehicleNumber: order.driverId.vehicleNumber,
                    vehicleType: order.driverId.vehicleType,
                    status: order.driverId.status,
                    currentLocation: order.driverId.location || { lat: 0, lng: 0 }
                } : null,

                returnDetails: order.returnDetails || null,

                timestamps: {
                    createdAt: order.createdAt,
                    updatedAt: order.updatedAt,
                    startedAt: order.startedAt || null,
                    arrivedAt: order.arrivedAt || null,
                    deliveredAt: order.deliveredAt || null
                }
            }
        });
    } catch (error) {
        console.error("getPharmacyOrderDetails Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// 2. GET AVAILABLE DRIVERS (Figma: Assign Delivery Boy list)
// Endpoint: GET /provider/pharmacy/orders/available-drivers
const getAvailableDrivers = async (req, res) => {
    try {
        const pharmacyId = req.user.id;
        // Sirf wahi drivers jo is pharmacy se linked hain aur 'Available' hain
        const drivers = await Driver.find({
            vendorId: pharmacyId,
            status: 'Available'
        }).select('name phone profilePic status vehicleNumber vehicleType');

        res.json({ success: true, data: drivers });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// =========================================================================
// 3. MANUAL ASSIGN DRIVER (Strict Unique Booking Match)
// Endpoint: POST /provider/pharmacy/orders/assign-manual
// =========================================================================
const assignDriverManual = async (req, res) => {
    try {
        const { orderId, driverId } = req.body;
        const pharmacyId = req.user.id;

        if (!orderId || !driverId) {
            return res.status(400).json({ success: false, message: "orderId and driverId are required." });
        }
        
        const driver = await Driver.findById(driverId);
        if (!driver || driver.status !== 'Available') {
            return res.status(400).json({ success: false, message: "Driver is no longer available" });
        }

        const isObjectId = mongoose.isValidObjectId(orderId);
        const now = new Date();

        // 1. Direct PharmacyBooking search
        let booking = await PharmacyBooking.findOne({
            pharmacyId,
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(orderId) }] : []),
                { orderId: String(orderId).trim() }
            ]
        });

        // 2. Agar frontend ne prescription ticket ID bheja ho, toh strictly ISI ticket ki booking dhoondein
        if (!booking) {
            const PharmacyPrescriptionRequest = mongoose.models.PharmacyPrescriptionRequest || require('../../../models/PharmacyPrescriptionRequest');
            const rxReq = await PharmacyPrescriptionRequest.findOne({
                pharmacyId,
                $or: [
                    ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(orderId) }] : []),
                    { requestId: String(orderId).trim() }
                ]
            });

            if (rxReq) {
                if (rxReq.bookingId) {
                    booking = await PharmacyBooking.findById(rxReq.bookingId);
                }
                if (!booking && rxReq.prescriptionImage) {
                    // Strict match by exact prescription file
                    booking = await PharmacyBooking.findOne({
                        pharmacyId,
                        prescriptionFile: rxReq.prescriptionImage
                    });
                }
            }
        }

        if (!booking) {
            return res.status(404).json({ 
                success: false, 
                message: `Order booking not found for ID: '${orderId}'.` 
            });
        }

        // 🌟 Assign Driver to the EXACT PharmacyBooking document
        booking.driverId = driverId;
        booking.deliveryStatus = 'Assigned';
        booking.status = 'Shipped';
        booking.assignedAt = now;
        await booking.save();

        // Driver ko Busy mark karein
        await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Busy' } });

        // Driver ko push notification
        try {
            await sendPushNotification(
                driverId,
                'driver',
                "New Delivery Assigned! 📦",
                `You have been assigned to deliver Prescription Order #${booking.orderId}.`,
                { orderId: booking._id.toString(), type: 'delivery_assigned' }
            );
        } catch (e) {}

        res.json({ 
            success: true, 
            message: "Driver assigned successfully to order!", 
            data: booking 
        });

    } catch (error) { 
        console.error("assignDriverManual Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};
// 4. AUTO-ASSIGN LOGIC (Background Process)
const triggerAutoAssignment = async (orderId) => {
    const order = await PharmacyBooking.findById(orderId);
    if (!order || order.deliveryStatus !== 'PendingAssignment') return;

    const nextDriver = await Driver.findOne({
        vendorId: order.pharmacyId,
        status: 'Available',
        _id: { $nin: order.rejectedBy }
    });

    if (nextDriver) {
        order.driverId = nextDriver._id;
        order.deliveryStatus = 'Assigned';
        order.assignedAt = new Date();
        await order.save();

        // 2 Minute Timer
        setTimeout(async () => {
            const checkOrder = await PharmacyBooking.findById(orderId);
            // 🚨 Check lagaya gaya hai ki agar driver ne abhi tak accept nahi kiya aur reassign nahi hua
            if (checkOrder && checkOrder.deliveryStatus === 'Assigned' && String(checkOrder.driverId) === String(nextDriver._id)) {
                checkOrder.rejectedBy.push(checkOrder.driverId);
                checkOrder.driverId = null;
                checkOrder.deliveryStatus = 'PendingAssignment';
                await checkOrder.save();
                triggerAutoAssignment(orderId); 
            }
        }, 120000); 
    }
};

// 5. REASSIGN DRIVER (Jab tak driver accept na kare)
// Endpoint: POST /provider/pharmacy/orders/reassign
const reassignDriverManual = async (req, res) => {
    try {
        const { orderId, newDriverId, isReturnReassignment = false } = req.body;
        const pharmacyId = req.user.id;

        const order = await PharmacyBooking.findById(orderId);
        if (!order) return res.status(404).json({ message: "Order not found" });

        const newDriver = await Driver.findById(newDriverId);
        if (!newDriver || newDriver.status !== 'Available') {
            return res.status(400).json({ message: "New driver is not available" });
        }

        // --- CASE A: REASSIGN FOR RETURN PICKUP ---
        if (isReturnReassignment || (order.returnDetails && order.returnDetails.status === 'Approved')) {
            if (order.returnDetails.pickupStatus === 'PickedUp' || order.returnDetails.pickupStatus === 'DeliveredToStore') {
                return res.status(400).json({ message: "Cannot reassign. Parcel is already collected by current driver." });
            }

            if (order.returnDetails.pickupDriverId) {
                await Driver.findByIdAndUpdate(order.returnDetails.pickupDriverId, { status: 'Available' });
            }

            order.returnDetails.pickupDriverId = newDriverId;
            order.returnDetails.pickupStatus = 'Assigned';
            await order.save();

            await Driver.findByIdAndUpdate(newDriverId, { status: 'Busy' });

            await sendPushNotification(newDriverId, 'driver', "Reassigned Return Pickup!", `You are now assigned to collect return for Order #${order.orderId}.`);

            return res.json({ success: true, message: "Return pickup reassigned to new driver successfully!", data: order });
        }

        // --- CASE B: REASSIGN FOR NORMAL DELIVERY ---
        const restrictedStatuses = ['Accepted', 'PickedUp', 'OutForDelivery', 'Delivered'];
        if (restrictedStatuses.includes(order.deliveryStatus)) {
            return res.status(400).json({ 
                message: `Cannot reassign. Order is already ${order.deliveryStatus} by the current driver.` 
            });
        }

        if (order.driverId) {
            await Driver.findByIdAndUpdate(order.driverId, { status: 'Available' });
            if (!order.rejectedBy.includes(order.driverId)) {
                order.rejectedBy.push(order.driverId);
            }
        }

        order.driverId = newDriverId;
        order.deliveryStatus = 'Assigned';
        order.assignedAt = new Date();
        await order.save();

        await Driver.findByIdAndUpdate(newDriverId, { status: 'Busy' });

        res.json({ 
            success: true, 
            message: "Order reassigned to new driver successfully", 
            data: order 
        });

    } catch (error) { 
        res.status(500).json({ message: error.message }); 
    }
};

// =========================================================================
// 1. UPDATE ORDER STATUS & AUTO-FREE DRIVER
// Endpoint: PATCH /provider/pharmacy/orders/status/:orderId
// =========================================================================
const updateOrderStatus = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { status, deliveryStatus } = req.body;
        const pharmacyId = req.user.id;

        // Coordinate dynamic checks
        const isObjectId = mongoose.Types.ObjectId.isValid(orderId.trim());
        const query = { pharmacyId };

        if (isObjectId) {
            query._id = orderId.trim();
        } else {
            query.orderId = orderId.trim();
        }

        const order = await PharmacyBooking.findOne(query);
        if (!order) {
            return res.status(400).json({ 
                success: false, 
                message: `Order not found or unauthorized to update status for order: '${orderId}'` 
            });
        }

        // Support both 'Completed' and 'Delivered' (Schema Enum normalization)
        let normalizedStatus = status;
        if (normalizedStatus === 'Completed') {
            normalizedStatus = 'Delivered';
        }

        if (normalizedStatus) order.status = normalizedStatus;
        if (deliveryStatus) order.deliveryStatus = deliveryStatus;

        // 🌟 1. Check if Order is Delivered / Completed
        const isDelivered = order.status === 'Delivered' || order.deliveryStatus === 'Delivered';

        // 🌟 2. Check Cancellation (User OR Driver)
        const isCancelled = order.status === 'Cancelled' || 
                            order.deliveryStatus === 'CancelledByDriver' || 
                            order.deliveryStatus === 'CancelledByUser' || 
                            order.deliveryStatus === 'UserRefused';

        if (isDelivered) {
            order.status = 'Delivered';
            order.deliveryStatus = 'Delivered';
            if (!order.deliveredAt) order.deliveredAt = new Date();
        }

        // 🌟 3. FREE THE DRIVER: Jab order Delivered ya Cancel (User/Driver kisi se bhi) ho jaye
        if ((isDelivered || isCancelled) && order.driverId) {
            await Driver.findByIdAndUpdate(
                order.driverId,
                { $set: { status: 'Available' } } // 👈 Driver ab free ho jayega
            );
            console.log(`[DRIVER SYNC]: Driver ${order.driverId} successfully freed and marked 'Available' for Order #${order.orderId}`);
        }

        // Save order changes
        await order.save();

        res.json({
            success: true,
            message: `Order status successfully updated to '${order.status}' and driver freed.`,
            data: order
        });
    } catch (error) {
        console.error("updateOrderStatus Error:", error);
        res.status(500).json({ 
            success: false, 
            message: error.message 
        });
    }
};

////////////////////////////////////////////
////// ai prescription requests ////////////
////////////////////////////////////////////

// 1. GET PENDING REQUESTS FOR CURRENT PHARMACY 
const getProviderPrescriptionRequests = async (req, res) => {
    try {
        const pharmacyId = req.user.id; // Logged-in pharmacist/pharmacy
        const { status } = req.query; // Filter option (e.g., 'Pending Review', 'Reviewing', etc.)

        let query = { pharmacyId };
        if (status) {
            query.status = status;
        }

        const requests = await PharmacyPrescriptionRequest.find(query)
            .populate('userId', 'name phone email')
            .sort({ createdAt: -1 });

        res.json({
            success: true,
            count: requests.length,
            data: requests
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 2. GET SPECIFIC PRESCRIPTION REQUEST DETAILS (Strict Unique Match)
// Endpoint: GET /provider/pharmacy/orders/prescription-request/details/:requestId
// =========================================================================
const getProviderPrescriptionRequestDetails = async (req, res) => {
    try {
        const { requestId } = req.params;
        const pharmacyId = req.user.id;

        if (!requestId) {
            return res.status(400).json({ success: false, message: "Request ID parameter is required." });
        }

        const isObjectId = mongoose.isValidObjectId(requestId);

        // 1. Dhoondhein prescription request
        const request = await PharmacyPrescriptionRequest.findOne({
            pharmacyId,
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(requestId) }] : []),
                { requestId: String(requestId).trim() }
            ]
        })
        .populate('userId', 'name phone email gender age')
        .lean();

        if (!request) {
            return res.status(404).json({ success: false, message: "Prescription request not found or unauthorized." });
        }

        // 🌟 FIX: STRICT MATCHING - Sirf ISI specific prescription slip se linked booking dhoondein
        let linkedBooking = null;

        if (request.bookingId) {
            linkedBooking = await PharmacyBooking.findById(request.bookingId)
                .select('_id orderId status deliveryStatus deliveryOTP driverId')
                .populate('driverId', 'name phone username vehicleNumber vehicleType profilePic status')
                .lean();
        }

        // Fallback: Exact prescriptionFile match (Never match by generic userId!)
        if (!linkedBooking && request.prescriptionImage) {
            linkedBooking = await PharmacyBooking.findOne({
                pharmacyId,
                prescriptionFile: request.prescriptionImage // 👈 Strict Unique Slip Match
            })
            .select('_id orderId status deliveryStatus deliveryOTP driverId')
            .populate('driverId', 'name phone username vehicleNumber vehicleType profilePic status')
            .lean();
        }

        // Driver resolve karein
        let assignedDriver = null;
        if (linkedBooking?.driverId && typeof linkedBooking.driverId === 'object') {
            assignedDriver = linkedBooking.driverId;
        }

        const isDriverAssigned = Boolean(assignedDriver);

        const responseData = {
            ...request,
            _id: request._id,
            mongoId: request._id,
            requestId: request.requestId,

            // Linked Real Booking Details
            bookingId: linkedBooking?._id || null,
            bookingMongoId: linkedBooking?._id || null,
            bookingOrderId: linkedBooking?.orderId || null,
            deliveryStatus: linkedBooking?.deliveryStatus || (isDriverAssigned ? "Assigned" : "PendingAssignment"),
            deliveryOTP: linkedBooking?.deliveryOTP || null,

            // 🌟 Button Flags (Ab naye order par apne aap true nahi hoga!)
            isDriverAssigned: isDriverAssigned,
            canAssignDriver: !isDriverAssigned && request.status === 'Paid',

            // 🌟 Driver Details (Sirf tabhi aayega jab sach mein assign hua ho)
            driver: assignedDriver ? {
                id: assignedDriver._id,
                name: assignedDriver.name,
                phone: assignedDriver.phone,
                email: assignedDriver.username || assignedDriver.email || "N/A",
                vehicleNumber: assignedDriver.vehicleNumber || "N/A",
                vehicleType: assignedDriver.vehicleType || "Bike",
                profilePic: assignedDriver.profilePic || null,
                status: assignedDriver.status
            } : null
        };

        res.status(200).json({
            success: true,
            data: responseData
        });

    } catch (error) {
        console.error("getProviderPrescriptionRequestDetails Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// =========================================================================
// 3. START REVIEW (Supports both Mongo _id and Custom Ticket requestId)
// Endpoint: POST /provider/pharmacy/orders/prescription-request/start-review/:requestId
// =========================================================================
const startPrescriptionReview = async (req, res) => {
    try {
        const { requestId } = req.params;
        const pharmacyId = req.user.id;

        if (!requestId || String(requestId).trim() === '') {
            return res.status(400).json({ success: false, message: "Request ID parameter is required." });
        }

        const cleanId = String(requestId).trim();
        const isObjectId = mongoose.isValidObjectId(cleanId);

        // 🌟 FIX: Dhoondhein chahe frontend ne MongoDB _id bheji ho ya String 'REQ-...'
        const request = await PharmacyPrescriptionRequest.findOne({
            pharmacyId,
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(cleanId) }] : []),
                { requestId: cleanId }
            ]
        });

        if (!request) {
            return res.status(404).json({ 
                success: false, 
                message: "Prescription request not found or unauthorized access." 
            });
        }

        // Status transition to 'Reviewing'
        if (request.status === 'Pending Review') {
            request.status = 'Reviewing';
            await request.save();
        }

        res.status(200).json({
            success: true,
            message: "Prescription review started successfully",
            data: request
        });
    } catch (error) {
        console.error("startPrescriptionReview Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// =========================================================================
// SUBMIT PHARMACIST REVIEW & GENERATE BILL (Dual ID Matching)
// Endpoint: POST /provider/pharmacy/orders/prescription-request/review/:requestId
// =========================================================================
const submitPharmacistReview = async (req, res) => {
    try {
        const { requestId } = req.params;
        const pharmacyId = req.user.id;
        const { items, deliveryCharge } = req.body; 

        if (!requestId || String(requestId).trim() === '') {
            return res.status(400).json({ success: false, message: "Request ID parameter is required." });
        }

        const cleanId = String(requestId).trim();
        const isObjectId = mongoose.isValidObjectId(cleanId);

        // 🌟 Dual ID matching (_id or requestId)
        const request = await PharmacyPrescriptionRequest.findOne({
            pharmacyId,
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(cleanId) }] : []),
                { requestId: cleanId }
            ]
        });

        if (!request) {
            return res.status(404).json({ 
                success: false, 
                message: "Review request not found or unauthorized to bill this prescription." 
            });
        }

        if (request.status !== 'Pending Review' && request.status !== 'Reviewing') {
            return res.status(400).json({ 
                success: false, 
                message: `Cannot generate bill. Current status is already '${request.status}'.` 
            });
        }

        let parsedItems = [];
        if (typeof items === 'string') {
            try { parsedItems = JSON.parse(items); } catch(e) { parsedItems = []; }
        } else if (Array.isArray(items)) {
            parsedItems = items;
        }

        if (parsedItems.length === 0) {
            return res.status(400).json({ success: false, message: "Please provide valid billed medicine items." });
        }

        let itemTotal = 0;
        let taxableTotal = 0;
        let cgstTotal = 0;
        let sgstTotal = 0;
        const verifiedItems = [];

        for (const item of parsedItems) {
            const qty = Number(item.quantity || 1);
            const subtotal = Number(item.pricePerUnit || 0) * qty;
            itemTotal += subtotal;

            let verifiedMrp = Number(item.mrp || 0);
            let verifiedHsn = null;

            if (mongoose.isValidObjectId(item.medicineId)) {
                const inventory = await MedicineInventory.findOne({
                    pharmacyId: request.pharmacyId,
                    medicineId: item.medicineId
                }).select('mrp hsn_number').lean();

                if (inventory) {
                    if (!verifiedMrp) verifiedMrp = Number(inventory.mrp || 0);
                    if (inventory.hsn_number) verifiedHsn = inventory.hsn_number;
                }
            }

            let cgstPercent = 0;
            let sgstPercent = 0;
            if (verifiedHsn && verifiedHsn.trim() !== "" && verifiedHsn.toUpperCase() !== "N/A") {
                const hsnConfig = await HsnMaster.findOne({ hsnCode: verifiedHsn.trim(), isActive: true });
                if (hsnConfig) {
                    const totalGst = Number(hsnConfig.totalGstPercent || 0);
                    cgstPercent = totalGst / 2;
                    sgstPercent = totalGst / 2;
                }
            }

            const totalGstPercent = cgstPercent + sgstPercent;
            const itemTaxableAmount = subtotal / (1 + (totalGstPercent / 100));
            const itemCgstAmount = itemTaxableAmount * (cgstPercent / 100);
            const itemSgstAmount = itemTaxableAmount * (sgstPercent / 100);

            taxableTotal += isNaN(itemTaxableAmount) ? 0 : itemTaxableAmount;
            cgstTotal += isNaN(itemCgstAmount) ? 0 : itemCgstAmount;
            sgstTotal += isNaN(itemSgstAmount) ? 0 : itemSgstAmount;

            verifiedItems.push({
                medicineId: mongoose.isValidObjectId(item.medicineId) ? item.medicineId : null,
                name: item.name,
                mrp: verifiedMrp,
                pricePerUnit: Number(item.pricePerUnit || 0),
                quantity: qty,
                totalPrice: subtotal,
                hsn_number: verifiedHsn || "",
                taxableAmount: Number((itemTaxableAmount || 0).toFixed(2)),
                cgstPercent,
                sgstPercent,
                cgstAmount: Number((itemCgstAmount || 0).toFixed(2)),
                sgstAmount: Number((itemSgstAmount || 0).toFixed(2))
            });
        }

        const totalAmount = itemTotal + Number(deliveryCharge || 0);

        request.verifiedBill = {
            items: verifiedItems,
            itemTotal,
            taxableTotal: Number((taxableTotal || 0).toFixed(2)),
            cgstTotal: Number((cgstTotal || 0).toFixed(2)),       
            sgstTotal: Number((sgstTotal || 0).toFixed(2)),       
            deliveryCharge: Number(deliveryCharge || 0),
            totalAmount: Math.round(totalAmount)
        };
        request.status = 'Bill Generated';
        await request.save();

        try {
            await sendPushNotification(
                request.userId,
                'user',
                "🧾 Prescription Verified & Bill Ready!",
                `Pharmacist has generated a bill of ₹${Math.round(totalAmount)} for your prescription #${request.requestId}. Tap to complete payment.`,
                { requestId: request._id.toString(), type: 'prescription_bill_generated' }
            );
        } catch (e) {}

        res.status(200).json({
            success: true,
            message: "Invoice successfully generated and sent to client.",
            data: request
        });
    } catch (error) {
        console.error("submitPharmacistReview Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// =========================================================================
// REJECT PRESCRIPTION REQUEST (Dual ID Matching)
// Endpoint: POST /provider/pharmacy/orders/prescription-request/reject/:requestId
// =========================================================================
const rejectPrescriptionRequest = async (req, res) => {
    try {
        const { requestId } = req.params;
        const { reason } = req.body;
        const pharmacyId = req.user.id;

        if (!requestId || String(requestId).trim() === '') {
            return res.status(400).json({ success: false, message: "Request ID parameter is required." });
        }

        const cleanId = String(requestId).trim();
        const isObjectId = mongoose.isValidObjectId(cleanId);

        // 🌟 Dual ID matching (_id or requestId)
        const request = await PharmacyPrescriptionRequest.findOne({
            pharmacyId,
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(cleanId) }] : []),
                { requestId: cleanId }
            ]
        });

        if (!request) {
            return res.status(404).json({ success: false, message: "Prescription request not found or unauthorized." });
        }

        if (request.status === 'Paid') {
            return res.status(400).json({ 
                success: false, 
                message: "Action Blocked: This prescription request is already paid and converted to an active order." 
            });
        }

        request.status = 'Rejected';
        request.rejectReason = reason || "Prescription verification failed or medicines out of stock.";
        await request.save();

        try {
            await sendPushNotification(
                request.userId,
                'user',
                "❌ Prescription Request Rejected",
                `Your prescription request #${request.requestId} was rejected. Reason: ${request.rejectReason}`,
                { requestId: request._id.toString(), type: 'prescription_rejected' }
            );
        } catch (e) {}

        res.status(200).json({
            success: true,
            message: "Prescription request has been rejected successfully.",
            rejectReason: request.rejectReason,
            data: request
        });
    } catch (error) {
        console.error("rejectPrescriptionRequest Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};





// =========================================================================
// 🚀 NEW: TRACK ALL PHARMACY DRIVERS & THEIR LIVE ACTIVE ORDERS
// Endpoint: GET /provider/pharmacy/orders/track-drivers
const trackPharmacyDrivers = async (req, res) => {
    try {
        const pharmacyId = req.user.id;

        // 🚨 HIDE SENSITIVE DRIVER DATA (Token, Aadhaar, Password)
        const drivers = await Driver.find({ vendorId: pharmacyId })
            .select('-token -aadhaarNumber -password -__v') // 👈 Sanitized for Vendor
            .lean();

        const driversTrackingData = [];

        for (let driver of drivers) {
            let currentActiveOrder = null;

            if (driver.status === 'Busy') {
                currentActiveOrder = await PharmacyBooking.findOne({
                    pharmacyId,
                    driverId: driver._id,
                    status: { $in: ['Packed', 'Shipped', 'Accepted', 'OutForDelivery'] }
                })
                .select('-deliveryOTP -paymentDetails.razorpaySignature -paymentDetails.razorpayOrderId -rejectedBy -__v') // 👈 Order sanitized
                .populate('userId', 'name phone')
                .lean();
            }

            driversTrackingData.push({
                ...driver,
                currentActiveOrder: currentActiveOrder || null
            });
        }

        res.json({
            success: true,
            count: driversTrackingData.length,
            data: driversTrackingData
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 🚀 NEW: GET PHARMACY ORDER INVOICE DETAILS (For Printing / PDF Generation)
// Endpoint: GET /provider/pharmacy/orders/invoice/:orderId
const getPharmacyOrderInvoiceDetails = async (req, res) => {
    try {
        const { orderId } = req.params;
        const pharmacyId = req.user.id;

        const order = await PharmacyBooking.findOne({
            $or: [{ _id: mongoose.isValidObjectId(orderId) ? orderId : new mongoose.Types.ObjectId() }, { orderId }],
            pharmacyId
        })
        .select('-deliveryOTP -rejectedBy -paymentDetails.razorpaySignature -paymentDetails.razorpayOrderId -__v')
        // 🚨 3. FULL POPULATE: CIN, GST, TAN, PAN, DL, FSSAI, Signature for Vendor Receipt
        .populate({
            path: 'pharmacyId',
            select: 'name address city state country phone email documents.cinNumber documents.gstNumber documents.tanNumber documents.panNumber documents.drugLicenseNumber documents.foodLicenseNumber documents.signatureImage documents.drugLicenses documents.drugLicenseType'
        })
        .populate('userId', 'name phone')
        .lean();

        if (!order) {
            return res.status(404).json({ success: false, message: "Order details not found." });
        }

        // Extract 2-digit State Code from GSTIN
        const gst = order.pharmacyId?.documents?.gstNumber || "";
        if (order.pharmacyId) {
            order.pharmacyId.stateCode = gst.length >= 2 ? gst.substring(0, 2) : "N/A";
        }

        let calculatedTaxableTotal = 0;
        let calculatedCgstTotal = 0;
        let calculatedSgstTotal = 0;
        const gstSlabBreakdown = {};

        const enrichedItems = await Promise.all(order.items.map(async (item) => {
            const itemQty = Number(item.quantity || 1);
            const itemTotalPrice = Number(item.price || 0) * itemQty;
            const hsn = item.hsn_number || "30049099";

            let batchNo = item.batch_number || "N/A";
            let expDate = item.expiry_date || "N/A";
            let packin = item.packaging || "10 TAB";

            if (item.medicineId && (batchNo === "N/A" || expDate === "N/A")) {
                const inv = await MedicineInventory.findOne({
                    pharmacyId: order.pharmacyId?._id || order.pharmacyId,
                    medicineId: item.medicineId
                }).sort({ expiry_date: 1 }).lean();

                if (inv) {
                    if (inv.batch_number) batchNo = inv.batch_number;
                    if (inv.expiry_date) expDate = moment(inv.expiry_date).format('MM/YY');
                    if (inv.packaging) packin = inv.packaging;
                }
            }

            let cgstP = item.cgstPercent;
            let sgstP = item.sgstPercent;
            if (cgstP === undefined || sgstP === undefined) {
                const isSupplement = hsn.startsWith('21');
                cgstP = isSupplement ? 9 : 6;
                sgstP = isSupplement ? 9 : 6;
            }

            const totalGstP = cgstP + sgstP;
            const taxableAmt = item.taxableAmount || Number((itemTotalPrice / (1 + (totalGstP / 100))).toFixed(2));
            const cgstAmt = item.cgstAmount || Number((taxableAmt * (cgstP / 100)).toFixed(2));
            const sgstAmt = item.sgstAmount || Number((taxableAmt * (sgstP / 100)).toFixed(2));

            calculatedTaxableTotal += taxableAmt;
            calculatedCgstTotal += cgstAmt;
            calculatedSgstTotal += sgstAmt;

            const slabKey = `${totalGstP}%`;
            if (!gstSlabBreakdown[slabKey]) {
                gstSlabBreakdown[slabKey] = { gstClass: slabKey, taxable: 0, cgst: 0, sgst: 0 };
            }
            gstSlabBreakdown[slabKey].taxable = Number((gstSlabBreakdown[slabKey].taxable + taxableAmt).toFixed(2));
            gstSlabBreakdown[slabKey].cgst = Number((gstSlabBreakdown[slabKey].cgst + cgstAmt).toFixed(2));
            gstSlabBreakdown[slabKey].sgst = Number((gstSlabBreakdown[slabKey].sgst + sgstAmt).toFixed(2));

            return {
                ...item,
                batch_number: batchNo,
                expiry_date: expDate,
                packaging: packin,
                hsn_number: hsn,
                discount: 0.00,
                taxableAmount: taxableAmt,
                cgstPercent: cgstP,
                sgstPercent: sgstP,
                cgstAmount: cgstAmt,
                sgstAmount: sgstAmt,
                itemTotalAmount: itemTotalPrice
            };
        }));

        order.items = enrichedItems;

        if (!order.billSummary.taxableTotal) {
            order.billSummary.taxableTotal = Number(calculatedTaxableTotal.toFixed(2));
            order.billSummary.cgstTotal = Number(calculatedCgstTotal.toFixed(2));
            order.billSummary.sgstTotal = Number(calculatedSgstTotal.toFixed(2));
        }

        order.billSummary.amountInWords = numberToWordsIndian(order.billSummary.totalAmount);
        order.billSummary.gstClassBreakdown = Object.values(gstSlabBreakdown);

        res.json({
            success: true,
            message: "Invoice data fetched successfully matching GST receipt.",
            data: order
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};



// =====================================================================================
// ================ pharmacy returns and replacements ====================================
// =====================================================================================
// REVIEW RETURN / REPLACEMENT REQUEST (Pharmacist Action)
// Endpoint: PUT /provider/pharmacy/orders/return-action/:orderId
const handleReturnRequestAction = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { action, rejectionReason } = req.body; // action: 'Approved' | 'Rejected'
        const pharmacyId = req.user.id;

        const order = await PharmacyBooking.findOne({
            $or: [{ _id: mongoose.isValidObjectId(orderId) ? orderId : new mongoose.Types.ObjectId() }, { orderId }],
            pharmacyId
        });

        if (!order || !order.returnDetails || order.returnDetails.status !== 'Requested') {
            return res.status(400).json({ success: false, message: "No active pending return request found for this order." });
        }

        if (action === 'Approved') {
            // 🛡️ DOUBLE RESTOCK FIX: Stock is NOT added here! It is only added when physical parcel is verified at store in 'confirmStoreReturnReceipt'
            order.returnDetails.status = 'Approved';
            order.returnDetails.resolvedAt = new Date();
            order.status = order.returnDetails.requestType === 'Return' ? 'Cancelled' : 'Shipped';
            order.paymentStatus = order.returnDetails.requestType === 'Return' ? 'Refund-Initiated' : order.paymentStatus;
            await order.save();

            return res.json({
                success: true,
                message: `Return request approved. Assign a driver to pick up the package from customer.`,
                data: order.returnDetails
            });
        } 
        
        if (action === 'Rejected') {
            if (!rejectionReason || rejectionReason.trim() === "") {
                return res.status(400).json({ success: false, message: "Rejection reason is required." });
            }

            order.returnDetails.status = 'Rejected';
            order.returnDetails.rejectionReason = rejectionReason.trim();
            order.returnDetails.resolvedAt = new Date();
            await order.save();

            return res.json({
                success: true,
                message: "Return request rejected.",
                data: order.returnDetails
            });
        }

        return res.status(400).json({ success: false, message: "Invalid action. Choose 'Approved' or 'Rejected'." });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 1. APPROVE RETURN & ASSIGN PICKUP DRIVER (In One Step)
// Endpoint: POST /provider/pharmacy/orders/return/assign-driver
const approveReturnAndAssignDriver = async (req, res) => {
    try {
        const { orderId, driverId } = req.body;
        const pharmacyId = req.user.id;

        const order = await PharmacyBooking.findOne({
            $or: [{ _id: mongoose.isValidObjectId(orderId) ? orderId : new mongoose.Types.ObjectId() }, { orderId }],
            pharmacyId
        });

        if (!order || !order.returnDetails || order.returnDetails.status !== 'Requested') {
            return res.status(400).json({ success: false, message: "No active pending return request found." });
        }

        const driver = await Driver.findById(driverId);
        if (!driver || driver.status !== 'Available') {
            return res.status(400).json({ success: false, message: "Selected driver is not available." });
        }

        const generatedReturnOTP = Math.floor(1000 + Math.random() * 9000).toString();

        order.returnDetails.status = 'Approved';
        order.returnDetails.pickupDriverId = driverId;
        order.returnDetails.pickupStatus = 'Assigned';
        order.returnDetails.returnOTP = generatedReturnOTP;
        order.returnDetails.resolvedAt = new Date();
        await order.save();

        await Driver.findByIdAndUpdate(driverId, { status: 'Busy' });

        // 🚨 1. Notify Driver
        await sendPushNotification(
            driverId,
            'driver',
            "New Return Pickup Task Assigned!",
            `You have been assigned to pick up return package for Order #${order.orderId}.`,
            { orderId: order._id.toString(), type: 'return_pickup_task' }
        );

        // 🚨 2. Notify Patient with Return OTP
        await sendPushNotification(
            order.userId,
            'user',
            "Return Request Approved!",
            `Your return request is approved. Pickup driver ${driver.name} is on the way. Share OTP ${generatedReturnOTP} upon collection.`,
            { orderId: order._id.toString(), returnOTP: generatedReturnOTP, type: 'return_approved' }
        );

        res.json({
            success: true,
            message: "Return request approved, pickup driver assigned, and OTP sent to customer!",
            data: {
                orderId: order.orderId,
                returnStatus: order.returnDetails.status,
                pickupStatus: order.returnDetails.pickupStatus,
                assignedDriver: { id: driver._id, name: driver.name, phone: driver.phone }
            }
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 2. REJECT RETURN REQUEST
// Endpoint: POST /provider/pharmacy/orders/return/reject
const rejectReturnRequest = async (req, res) => {
    try {
        const { orderId, rejectionReason } = req.body;
        const pharmacyId = req.user.id;

        if (!rejectionReason || rejectionReason.trim() === "") {
            return res.status(400).json({ success: false, message: "Rejection reason is required." });
        }

        const order = await PharmacyBooking.findOne({
            $or: [{ _id: mongoose.isValidObjectId(orderId) ? orderId : new mongoose.Types.ObjectId() }, { orderId }],
            pharmacyId
        });

        if (!order || !order.returnDetails || order.returnDetails.status !== 'Requested') {
            return res.status(400).json({ success: false, message: "No active pending return request found." });
        }

        order.returnDetails.status = 'Rejected';
        order.returnDetails.rejectionReason = rejectionReason.trim();
        order.returnDetails.resolvedAt = new Date();
        await order.save();

        res.json({
            success: true,
            message: "Return request rejected.",
            data: order.returnDetails
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// FINAL PHARMACIST STORE VERIFICATION & RESTOCK ACTION
// endpoint: POST /provider/pharmacy/orders/return/confirm-store-receipt
const confirmStoreReturnReceipt = async (req, res) => {
    try {
        const { orderId, decision, remarks, rejectionReason } = req.body; 
        const pharmacyId = req.user.id;

        const order = await PharmacyBooking.findOne({
            $or: [{ _id: mongoose.isValidObjectId(orderId) ? orderId : new mongoose.Types.ObjectId() }, { orderId }],
            pharmacyId
        });

        if (!order || !order.returnDetails || order.returnDetails.status !== 'CollectedByDriver') {
            return res.status(400).json({ 
                success: false, 
                message: "Order parcel must be physically collected by driver before final store verification." 
            });
        }

        // =========================================================================
        // CASE 1: RETURN APPROVED (Restores stock & queues Admin Refund)
        // =========================================================================
        if (decision === 'Approve_And_Restock') {
            for (const item of order.items) {
                if (!item.medicineId) continue;
                await MedicineInventory.findOneAndUpdate(
                    { pharmacyId, medicineId: item.medicineId },
                    { 
                        $inc: { stock_quantity: Number(item.quantity || 1) }, 
                        $set: { is_available: true } 
                    }
                );
            }

            order.returnDetails.status = 'Completed';
            order.returnDetails.pickupStatus = 'DeliveredToStore';
            order.returnDetails.vendorVerificationNote = remarks || "Package verified and accepted at store.";
            order.returnDetails.storeReceivedAt = new Date();
            order.status = 'Cancelled';
            
            // Queue for Admin Razorpay Payout
            order.paymentStatus = order.paymentMethod === 'Online' ? 'Refund-Initiated' : 'Refunded';
            await order.save();

            // Notify Customer
            try {
                await sendPushNotification(
                    order.userId,
                    'user',
                    "Return Verified & Refund Processed!",
                    `Your return for Order #${order.orderId} was verified at store. Refund of ₹${order.billSummary.totalAmount} has been initiated.`,
                    { orderId: order._id.toString(), type: 'return_completed' }
                );
            } catch (e) {}

            return res.json({
                success: true,
                message: "Return confirmed! Stock restored to inventory and refund sent to Admin queue.",
                data: order
            });
        }

        // =========================================================================
        // CASE 2: REPLACEMENT APPROVED (Deducts fresh stock & generates new Delivery OTP)
        // =========================================================================
        if (decision === 'Approve_And_Replace') {
            for (const item of order.items) {
                if (!item.medicineId) continue;
                const inv = await MedicineInventory.findOne({ 
                    pharmacyId, 
                    medicineId: item.medicineId,
                    is_available: true,
                    stock_quantity: { $gte: Number(item.quantity || 1) }
                });

                if (!inv) {
                    return res.status(400).json({
                        success: false,
                        message: `Cannot process Replacement: '${item.name}' is OUT OF STOCK. Please choose 'Approve_And_Restock' (Return & Refund) instead.`
                    });
                }
            }

            // Deduct replacement stock atomically
            for (const item of order.items) {
                if (!item.medicineId) continue;
                await MedicineInventory.findOneAndUpdate(
                    { pharmacyId, medicineId: item.medicineId },
                    { $inc: { stock_quantity: -Number(item.quantity || 1) } }
                );
            }

            const freshDeliveryOTP = Math.floor(1000 + Math.random() * 9000).toString();

            order.returnDetails.status = 'Completed';
            order.returnDetails.pickupStatus = 'DeliveredToStore';
            order.returnDetails.vendorVerificationNote = remarks || "Replacement product packed and ready for dispatch.";
            order.returnDetails.storeReceivedAt = new Date();
            
            order.status = 'Packed'; 
            order.deliveryStatus = 'PendingAssignment';
            order.deliveryOTP = freshDeliveryOTP;
            order.driverId = null; 
            await order.save();

            // Notify Customer
            try {
                await sendPushNotification(
                    order.userId,
                    'user',
                    "Replacement Dispatched!",
                    `Fresh replacement package packed for Order #${order.orderId}. Delivery OTP: ${freshDeliveryOTP}.`,
                    { orderId: order._id.toString(), otp: freshDeliveryOTP, type: 'replacement_packed' }
                );
            } catch (e) {}

            return res.json({
                success: true,
                message: "Replacement confirmed & stock deducted! Fresh Delivery OTP generated. Please assign a driver.",
                data: {
                    orderId: order.orderId,
                    status: order.status,
                    deliveryStatus: order.deliveryStatus,
                    newDeliveryOTP: order.deliveryOTP
                }
            });
        }

        // =========================================================================
        // CASE 3: STORE REJECTION (Damaged / Tampered product)
        // =========================================================================
        if (decision === 'Reject_Damaged') {
            if (!rejectionReason) {
                return res.status(400).json({ success: false, message: "Rejection reason is required." });
            }

            order.returnDetails.status = 'Rejected';
            order.returnDetails.rejectionReason = rejectionReason;
            order.returnDetails.storeReceivedAt = new Date();
            await order.save();

            return res.json({
                success: true,
                message: "Return parcel rejected at store desk.",
                data: order
            });
        }

        return res.status(400).json({ success: false, message: "Invalid decision option." });

    } catch (error) {
        console.error("Confirm Store Return Receipt Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 2. GET CANCELLED AND RETURNED/REPLACEMENT ORDERS FOR PHARMACY VENDOR
// Endpoint: GET /provider/pharmacy/orders/cancelled-and-returned?page=1&limit=20
// =========================================================================
const getCancelAndReturnOrders = async (req, res) => {
    try {
        const { type, page = 1, limit = 20 } = req.query; // type: 'Cancelled' | 'Return' | 'Replacement' | 'All'
        const skip = (parseInt(page) - 1) * parseInt(limit);
        const limitVal = parseInt(limit);

        const pharmacyObjectId = new mongoose.Types.ObjectId(req.user.id);

        // 🌟 Base Filter: Cancelled orders (By User OR Driver) YA Return/Replacement wale orders
        let matchQuery = {
            pharmacyId: pharmacyObjectId,
            $or: [
                { status: 'Cancelled' },
                { deliveryStatus: 'CancelledByDriver' },
                { deliveryStatus: 'CancelledByUser' }, // 👈 User cancellation support added
                { 'returnDetails.status': { $nin: ['None', null] } }
            ]
        };

        // Optional filter agar vendor sirf Cancelled ya sirf Return dekhna chahe
        if (type === 'Cancelled') {
            matchQuery = {
                pharmacyId: pharmacyObjectId,
                $or: [
                    { status: 'Cancelled' },
                    { deliveryStatus: 'CancelledByDriver' },
                    { deliveryStatus: 'CancelledByUser' } // 👈 User cancellation support added
                ]
            };
        } else if (type === 'Return') {
            matchQuery = {
                pharmacyId: pharmacyObjectId,
                'returnDetails.status': { $nin: ['None', null] },
                'returnDetails.requestType': 'Return'
            };
        } else if (type === 'Replacement') {
            matchQuery = {
                pharmacyId: pharmacyObjectId,
                'returnDetails.status': { $nin: ['None', null] },
                'returnDetails.requestType': 'Replacement'
            };
        }

        const total = await PharmacyBooking.countDocuments(matchQuery);

        const orders = await PharmacyBooking.find(matchQuery)
            .populate('userId', 'name phone email')
            .populate('driverId', 'name phone vehicleNumber')
            .populate('returnDetails.pickupDriverId', 'name phone vehicleNumber')
            .sort({ updatedAt: -1 }) // Latest activity pehle
            .skip(skip)
            .limit(limitVal)
            .lean();

        const formattedOrders = orders.map(order => {
            const isCancelled = order.status === 'Cancelled' || 
                                order.deliveryStatus === 'CancelledByDriver' || 
                                order.deliveryStatus === 'CancelledByUser';
            const isReturnOrReplacement = order.returnDetails && order.returnDetails.status !== 'None';

            // 🌟 Identify whether it was cancelled by Customer or Driver
            let cancelledBySource = "Customer";
            if (order.deliveryStatus === 'CancelledByDriver') {
                cancelledBySource = "Driver";
            } else if (order.deliveryStatus === 'CancelledByUser') {
                cancelledBySource = "Customer";
            }

            return {
                _id: order._id,
                orderId: order.orderId,
                orderType: order.orderType || 'General',
                status: order.status,
                deliveryStatus: order.deliveryStatus,
                isRapid: Boolean(order.isRapid),
                
                // Flag to identify ticket type in Vendor UI
                category: isCancelled && !isReturnOrReplacement 
                    ? `Cancelled Order (${cancelledBySource})` 
                    : (order.returnDetails?.requestType || 'Return/Replacement'),

                customer: {
                    id: order.userId?._id || null,
                    name: order.userId?.name || order.address?.name || "Customer",
                    phone: order.userId?.phone || order.address?.phone || ""
                },

                deliveryCity: order.address?.city || "",

                // 🌟 Accurate Cancellation Info for Vendor UI
                isCancelled: isCancelled,
                cancelledBy: isCancelled ? cancelledBySource : null, // 'Customer' | 'Driver'
                cancelReason: order.cancelReason || (cancelledBySource === 'Driver' ? "Cancelled by driver" : "Cancelled by customer"),
                cancellationFeeApplied: order.billSummary?.cancellationFeeApplied || 0,

                // 🌟 Return / Replacement Info
                isReturn: isReturnOrReplacement,
                returnDetails: isReturnOrReplacement ? {
                    requestType: order.returnDetails.requestType || 'Return',
                    status: order.returnDetails.status, // 'Requested', 'Approved', 'CollectedByDriver', 'Completed', 'Rejected'
                    reason: order.returnDetails.reason || "",
                    userComments: order.returnDetails.userComments || "",
                    proofImages: order.returnDetails.proofImages || [],
                    refundAmount: order.returnDetails.refundAmount || 0,
                    rejectionReason: order.returnDetails.rejectionReason || null,
                    requestedAt: order.returnDetails.requestedAt || null,
                    pickupDriver: order.returnDetails.pickupDriverId ? {
                        id: order.returnDetails.pickupDriverId._id,
                        name: order.returnDetails.pickupDriverId.name,
                        phone: order.returnDetails.pickupDriverId.phone
                    } : null
                } : null,

                // Financials
                totalAmount: order.billSummary?.totalAmount || 0,
                paymentMethod: order.paymentMethod,
                paymentStatus: order.paymentStatus,

                // Items Overview
                itemsCount: order.items?.length || 0,
                itemsSummary: (order.items || []).map(i => ({
                    name: i.name,
                    quantity: i.quantity,
                    price: i.price
                })),

                updatedAt: order.updatedAt,
                formattedDate: moment(order.updatedAt).format('DD MMM YYYY, hh:mm A')
            };
        });

        res.status(200).json({
            success: true,
            total,
            count: formattedOrders.length,
            currentPage: parseInt(page),
            totalPages: Math.ceil(total / limitVal),
            data: formattedOrders
        });

    } catch (error) {
        console.error("getCancelAndReturnOrders Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};


///////////////////////////////////////////////////////////////
/////////// Pharmacy Direct Order Creation Logic //////////////
///////////////////////////////////////////////////////////////


// =========================================================================
// 🧮 HELPER: DEDICATED BILL CALCULATION FOR PHARMACY DIRECT ORDERS
// (Allows Chemist to manually enter ANY custom delivery charge)
// =========================================================================
const calculateDirectPharmacyBillHelper = async (medicines = [], manualDeliveryCharge = 0) => {
    let rawItemTotalWithoutPromo = 0;
    let itemTotal = 0;
    let taxableTotal = 0;
    let cgstTotal = 0;
    let sgstTotal = 0;

    const processedItems = [];

    for (const item of medicines) {
        const rawPrice = item.price ?? item.vendor_price ?? 0;
        const pricePerUnit = (!isNaN(Number(rawPrice)) && rawPrice !== null && rawPrice !== "") ? Number(rawPrice) : 0;

        const rawQty = item.quantity ?? 1;
        const orderedQty = (!isNaN(Number(rawQty)) && rawQty !== null && rawQty !== "") ? Math.max(1, Number(rawQty)) : 1;

        const rawMrp = item.mrp ?? pricePerUnit;
        const lineItemMrp = (!isNaN(Number(rawMrp)) && rawMrp !== null && rawMrp !== "") ? Number(rawMrp) : pricePerUnit;

        const lineItemTotal = pricePerUnit * orderedQty;
        const lineOriginalTotal = lineItemMrp * orderedQty;

        itemTotal += lineItemTotal;
        rawItemTotalWithoutPromo += lineOriginalTotal;

        // Dynamic HSN & GST Lookup
        const hsn = item.hsn_number && item.hsn_number.trim() !== "" ? item.hsn_number.trim() : "30049099";
        let cgstPercent = 6;
        let sgstPercent = 6;

        if (hsn) {
            const hsnConfig = await HsnMaster.findOne({ hsnCode: hsn, isActive: true });
            if (hsnConfig) {
                const totalGst = Number(hsnConfig.totalGstPercent || 12);
                cgstPercent = totalGst / 2;
                sgstPercent = totalGst / 2;
            }
        }

        const totalGstPercent = cgstPercent + sgstPercent;
        const lineTaxable = lineItemTotal / (1 + (totalGstPercent / 100));
        const lineCgst = lineTaxable * (cgstPercent / 100);
        const lineSgst = lineTaxable * (sgstPercent / 100);

        taxableTotal += isNaN(lineTaxable) ? 0 : lineTaxable;
        cgstTotal += isNaN(lineCgst) ? 0 : lineCgst;
        sgstTotal += isNaN(lineSgst) ? 0 : lineSgst;

        processedItems.push({
            medicineId: item.medicineId || null,
            name: item.name || "Medicine",
            mrp: lineItemMrp,
            price: pricePerUnit,
            quantity: orderedQty,
            duration: item.duration || "Full Course",
            hsn_number: hsn,
            taxableAmount: Number((lineTaxable || 0).toFixed(2)),
            cgstPercent,
            sgstPercent,
            cgstAmount: Number((lineCgst || 0).toFixed(2)),
            sgstAmount: Number((lineSgst || 0).toFixed(2)),
            isReturnAllowed: Boolean(item.isReturnAllowed),
            isReplacementAllowed: Boolean(item.isReplacementAllowed)
        });
    }

    // 🚨 Pharmacy can freely enter ANY delivery charge (0, 30, 75, 120, etc.)
    const parsedDeliveryCharge = (!isNaN(Number(manualDeliveryCharge)) && manualDeliveryCharge !== null) 
        ? Math.max(0, Number(manualDeliveryCharge)) 
        : 0;

    const grandTotal = Math.round(itemTotal + parsedDeliveryCharge);
    const comboSavings = Math.max(0, Math.round(rawItemTotalWithoutPromo - itemTotal));

    return {
        processedItems,
        billSummary: {
            itemTotal: Math.round(itemTotal),
            originalItemTotal: Math.round(rawItemTotalWithoutPromo),
            comboSavings,
            deliveryCharge: parsedDeliveryCharge,
            rapidDeliveryCharge: 0,
            slotCharge: 0,
            couponDiscount: 0,
            taxableTotal: Number((taxableTotal || 0).toFixed(2)),
            cgstTotal: Number((cgstTotal || 0).toFixed(2)),
            sgstTotal: Number((sgstTotal || 0).toFixed(2)),
            totalAmount: grandTotal
        }
    };
};

// =========================================================================
// 1. PHARMACY DIRECT ORDER CREATION (By Chemist)
// Endpoint: POST /provider/pharmacy/orders/create-direct
// =========================================================================
const pharmacyCreateOrder = async (req, res) => {
    try {
        const pharmacyId = req.user.id;
        const {
            customerName,
            customerEmail,
            customerPhone,
            address,
            medicines,
            driverId,
            deliveryCharge = 0, // Chemist sets ANY custom charge here
            paymentMethod = 'COD',
            collectionType = 'Home Delivery',
            anyInstruction = "",
            appointmentDate,
            appointmentTime
        } = req.body;

        // 1. Validations
        if (!customerName || !customerPhone) {
            return res.status(400).json({
                success: false,
                message: "Customer name and customer phone number are required."
            });
        }

        let parsedAddress = {};
        if (collectionType === 'Home Delivery') {
            if (typeof address === 'string') {
                try { parsedAddress = JSON.parse(address); } catch (e) { parsedAddress = { houseNo: address }; }
            } else if (typeof address === 'object' && address !== null) {
                parsedAddress = address;
            }

            if (!parsedAddress.houseNo && !parsedAddress.address && !parsedAddress.city) {
                return res.status(400).json({
                    success: false,
                    message: "Complete delivery address (houseNo/address, city, pincode) is required for Home Delivery."
                });
            }
            if (!parsedAddress.name) parsedAddress.name = customerName;
            if (!parsedAddress.phone) parsedAddress.phone = customerPhone;
        }

        // 2. Parse Medicines Payload
        let parsedMedicines = [];
        if (typeof medicines === 'string') {
            try { parsedMedicines = JSON.parse(medicines); } catch (e) { parsedMedicines = []; }
        } else if (Array.isArray(medicines)) {
            parsedMedicines = medicines;
        }

        if (!parsedMedicines || parsedMedicines.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Please provide at least one medicine item in 'medicines' array."
            });
        }

        // 3. Resolve or Auto-Create User Account
        const User = require('../../../models/User');
        let customerUser = await User.findOne({
            $or: [
                { phone: customerPhone.trim() },
                ...(customerEmail ? [{ email: customerEmail.trim().toLowerCase() }] : [])
            ]
        });

        if (!customerUser) {
            customerUser = await User.create({
                name: customerName.trim(),
                phone: customerPhone.trim(),
                email: customerEmail ? customerEmail.trim().toLowerCase() : undefined,
                role: 'user',
                profileStatus: 'Approved',
                isUserRegistered: false
            });
        }

        // 4. Validate & Assign Driver (If provided)
        let assignedDriver = null;
        let deliveryStatus = 'PendingAssignment';

        if (driverId && collectionType === 'Home Delivery') {
            if (!mongoose.Types.ObjectId.isValid(driverId)) {
                return res.status(400).json({ success: false, message: "Invalid driver ID format." });
            }
            assignedDriver = await Driver.findOne({
                _id: driverId,
                vendorId: pharmacyId,
                vendorType: 'Pharmacy'
            });

            if (!assignedDriver) {
                return res.status(404).json({ success: false, message: "Driver not found or does not belong to your store." });
            }
            if (assignedDriver.status === 'Offline') {
                return res.status(400).json({ success: false, message: "Selected driver is currently Offline." });
            }

            deliveryStatus = 'Assigned';
        }

        // 5. Inventory Verification & Stock Deductions
        const preparedItemsForCalc = [];

        for (const item of parsedMedicines) {
            const requestedQty = Math.max(1, Number(item.quantity || 1));
            let targetInventory = null;

            if (item.inventoryId && mongoose.isValidObjectId(item.inventoryId)) {
                targetInventory = await MedicineInventory.findOne({
                    _id: item.inventoryId,
                    pharmacyId,
                    is_available: true
                }).populate('medicineId');
            } else if (item.medicineId && mongoose.isValidObjectId(item.medicineId)) {
                targetInventory = await MedicineInventory.findOne({
                    medicineId: item.medicineId,
                    pharmacyId,
                    is_available: true,
                    stock_quantity: { $gte: requestedQty }
                }).populate('medicineId').sort({ expiry_date: 1 });
            } else if (item.name) {
                targetInventory = await MedicineInventory.findOne({
                    pharmacyId,
                    is_available: true,
                    stock_quantity: { $gte: requestedQty }
                }).populate({
                    path: 'medicineId',
                    match: { name: new RegExp(`^${item.name.trim()}$`, 'i') }
                }).sort({ expiry_date: 1 });
            }

            const unitPrice = item.price !== undefined ? Number(item.price) : Number(targetInventory?.vendor_price || 0);
            const lineItemMrp = item.mrp !== undefined ? Number(item.mrp) : Number(targetInventory?.mrp || unitPrice);

            if (unitPrice <= 0) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid unit price for medicine: '${item.name || "Item"}'. Must be greater than 0.`
                });
            }

            // Deduct Stock if inventory batch exists
            if (targetInventory) {
                if (targetInventory.stock_quantity < requestedQty) {
                    return res.status(400).json({
                        success: false,
                        message: `Insufficient inventory stock for '${targetInventory.medicineId?.name || item.name}'. In-stock: ${targetInventory.stock_quantity}.`
                    });
                }

                targetInventory.stock_quantity -= requestedQty;
                if (targetInventory.stock_quantity === 0) {
                    targetInventory.is_available = false;
                }
                await targetInventory.save();
            }

            preparedItemsForCalc.push({
                medicineId: targetInventory?.medicineId?._id || (mongoose.isValidObjectId(item.medicineId) ? item.medicineId : null),
                name: item.name || targetInventory?.medicineId?.name || "Medicine",
                mrp: lineItemMrp,
                price: unitPrice,
                quantity: requestedQty,
                duration: item.duration || "Full Course",
                hsn_number: targetInventory?.hsn_number || item.hsn_number || "30049099",
                isReturnAllowed: targetInventory ? Boolean(targetInventory.isReturnAllowed) : false,
                isReplacementAllowed: targetInventory ? Boolean(targetInventory.isReplacementAllowed) : false
            });
        }

        // 6. 🧮 Use Dedicated Bill Helper for Custom Price & Custom Delivery Fee
        const { processedItems, billSummary } = await calculateDirectPharmacyBillHelper(preparedItemsForCalc, deliveryCharge);

        const customOrderId = `DW-DIR-${Date.now().toString().slice(-6)}${Math.floor(100 + Math.random() * 900)}`;
        const freshDeliveryOtp = Math.floor(1000 + Math.random() * 9000).toString();

        // 7. Create Booking Document with dedicated Pharmacy markers
        const newOrder = await PharmacyBooking.create({
            userId: customerUser._id,
            pharmacyId,
            orderId: customOrderId,
            orderType: 'General',
            collectionType,
            appointmentDate: appointmentDate ? new Date(appointmentDate) : new Date(),
            appointmentTime: appointmentTime || (collectionType === 'Home Delivery' ? "Standard Delivery (3 Hours)" : "Self Pickup"),
            items: processedItems,
            address: parsedAddress,
            anyIntruction: anyInstruction.trim(),
            driverId: assignedDriver?._id || null,
            deliveryStatus,
            status: assignedDriver ? 'Shipped' : (collectionType === 'Self Pickup' ? 'Packed' : 'Placed'),
            deliveryOTP: freshDeliveryOtp,
            paymentMethod,
            paymentStatus: paymentMethod === 'Online' ? 'Paid' : 'Pending',
            billSummary,

            // 🌟 DEDICATED PHARMACY CREATED ORDER TAGS
            isDirectPharmacyCreated: true,
            createdByPharmacyId: pharmacyId
        });

        // 8. Assign Driver if selected
        if (assignedDriver) {
            await Driver.findByIdAndUpdate(assignedDriver._id, { $set: { status: 'Busy' } });
            try {
                await sendPushNotification(
                    assignedDriver._id,
                    'driver',
                    "New Delivery Assigned! 📦",
                    `Direct Order #${newOrder.orderId} assigned. Drop address: ${parsedAddress.city || "Customer location"}.`,
                    { orderId: newOrder._id.toString(), type: 'delivery_assigned' }
                );
            } catch (e) {}
        }

        return res.status(201).json({
            success: true,
            message: "Direct pharmacy order created successfully and stock updated!",
            data: newOrder
        });

    } catch (error) {
        console.error("pharmacyCreateOrder Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 2. GET ONLY PHARMACY-CREATED ORDERS LIST
// Endpoint: GET /provider/pharmacy/orders/pharmacy-created/list?page=1&limit=20&status=...&search=...
// =========================================================================
const getPharmacyCreatedOrderList = async (req, res) => {
    try {
        const pharmacyId = req.user.id;
        const { status, search, page = 1, limit = 20 } = req.query;

        const pageNum = Math.max(1, parseInt(page) || 1);
        const limitNum = Math.max(1, parseInt(limit) || 20);
        const skip = (pageNum - 1) * limitNum;

        // 🚨 STRICT QUERY: Only orders created directly by this pharmacy
        let query = {
            pharmacyId: new mongoose.Types.ObjectId(pharmacyId),
            $or: [
                { isDirectPharmacyCreated: true },
                { createdByPharmacyId: new mongoose.Types.ObjectId(pharmacyId) },
                { orderId: { $regex: /^DW-DIR-/i } } // Fallback match for direct prefix
            ]
        };

        if (status && status !== 'All') {
            query.status = status;
        }

        if (search && search.trim() !== '') {
            const cleanSearch = search.trim();
            query.$and = [
                {
                    $or: [
                        { orderId: { $regex: cleanSearch, $options: 'i' } },
                        { 'address.name': { $regex: cleanSearch, $options: 'i' } },
                        { 'address.phone': { $regex: cleanSearch, $options: 'i' } }
                    ]
                }
            ];
        }

        const [total, orders] = await Promise.all([
            PharmacyBooking.countDocuments(query),
            PharmacyBooking.find(query)
                .populate('userId', 'name phone email')
                .populate('driverId', 'name phone vehicleNumber vehicleType status profilePic')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limitNum)
                .lean()
        ]);

        const formattedOrders = orders.map(order => ({
            _id: order._id,
            orderId: order.orderId,
            status: order.status,
            deliveryStatus: order.deliveryStatus,
            collectionType: order.collectionType,
            paymentMethod: order.paymentMethod,
            paymentStatus: order.paymentStatus,
            deliveryOTP: order.deliveryOTP,
            anyInstruction: order.anyIntruction || "",

            customer: {
                id: order.userId?._id || null,
                name: order.address?.name || order.userId?.name || "Customer",
                phone: order.address?.phone || order.userId?.phone || "",
                email: order.userId?.email || ""
            },

            deliveryAddress: order.address,

            // Line items summary
            itemsCount: order.items?.length || 0,
            items: (order.items || []).map(i => ({
                medicineId: i.medicineId,
                name: i.name,
                price: i.price,
                mrp: i.mrp,
                quantity: i.quantity,
                total: i.price * i.quantity
            })),

            // Financials with Chemist's entered delivery fee
            billSummary: {
                itemTotal: order.billSummary?.itemTotal || 0,
                deliveryCharge: order.billSummary?.deliveryCharge || 0, // 👈 Pharmacy's manually entered charge
                taxableTotal: order.billSummary?.taxableTotal || 0,
                cgstTotal: order.billSummary?.cgstTotal || 0,
                sgstTotal: order.billSummary?.sgstTotal || 0,
                totalAmount: order.billSummary?.totalAmount || 0
            },

            assignedDriver: order.driverId ? {
                id: order.driverId._id,
                name: order.driverId.name,
                phone: order.driverId.phone,
                vehicleNumber: order.driverId.vehicleNumber,
                vehicleType: order.driverId.vehicleType,
                status: order.driverId.status
            } : null,

            createdAt: order.createdAt,
            formattedDate: moment(order.createdAt).format('DD MMM YYYY, hh:mm A')
        }));

        return res.status(200).json({
            success: true,
            total,
            count: formattedOrders.length,
            currentPage: pageNum,
            totalPages: Math.ceil(total / limitNum) || 1,
            data: formattedOrders
        });

    } catch (error) {
        console.error("getPharmacyCreatedOrderList Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 3. GET SINGLE PHARMACY-CREATED ORDER DETAILS (By Mongo _id or custom orderId)
// Endpoint: GET /provider/pharmacy/orders/pharmacy-created/details/:orderId
// =========================================================================
const getPharmacyCreatedOrderDetails = async (req, res) => {
    try {
        const { orderId } = req.params;
        const pharmacyId = req.user.id;

        if (!orderId) {
            return res.status(400).json({ success: false, message: "orderId parameter is required." });
        }

        const isObjectId = mongoose.isValidObjectId(orderId);

        // 🚨 STRICT QUERY: Matches only if it is a pharmacy-created order belonging to this store
        const query = {
            pharmacyId: new mongoose.Types.ObjectId(pharmacyId),
            $and: [
                {
                    $or: [
                        { isDirectPharmacyCreated: true },
                        { createdByPharmacyId: new mongoose.Types.ObjectId(pharmacyId) },
                        { orderId: { $regex: /^DW-DIR-/i } }
                    ]
                },
                {
                    $or: [
                        ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(orderId) }] : []),
                        { orderId: String(orderId).trim() }
                    ]
                }
            ]
        };

        const order = await PharmacyBooking.findOne(query)
            .populate('userId', 'name phone email gender age profilePic')
            .populate('driverId', 'name phone vehicleNumber vehicleType status location profilePic')
            .populate('items.medicineId', 'name packaging image_url salt_composition')
            .lean();

        if (!order) {
            return res.status(404).json({
                success: false,
                message: "Direct pharmacy order not found or you are not authorized to view this ticket."
            });
        }

        // Driver details mapping
        const driverDetails = order.driverId ? {
            id: order.driverId._id,
            name: order.driverId.name,
            phone: order.driverId.phone,
            vehicleNumber: order.driverId.vehicleNumber || "N/A",
            vehicleType: order.driverId.vehicleType || "Bike",
            profilePic: order.driverId.profilePic || null,
            status: order.driverId.status || "Busy",
            currentLocation: {
                lat: Number(order.driverId.location?.lat || 0),
                lng: Number(order.driverId.location?.lng || 0)
            }
        } : null;

        return res.status(200).json({
            success: true,
            data: {
                _id: order._id,
                orderId: order.orderId,
                isDirectPharmacyCreated: true,
                orderType: 'Direct Counter/Store Order',
                status: order.status,
                deliveryStatus: order.deliveryStatus,
                collectionType: order.collectionType,
                deliveryOTP: order.deliveryOTP,
                anyInstruction: order.anyIntruction || "",

                customer: {
                    id: order.userId?._id || null,
                    name: order.address?.name || order.userId?.name || "Customer",
                    phone: order.address?.phone || order.userId?.phone || "",
                    email: order.userId?.email || "",
                    gender: order.userId?.gender || null,
                    age: order.userId?.age || null
                },

                deliveryAddress: order.address,

                itemsCount: order.items?.length || 0,
                items: (order.items || []).map(item => ({
                    medicineId: item.medicineId?._id || item.medicineId,
                    name: item.name,
                    image: item.medicineId?.image_url?.[0] || null,
                    packaging: item.medicineId?.packaging || "10 tablets in 1 strip",
                    price: Number(item.price || 0),
                    mrp: Number(item.mrp || item.price || 0),
                    quantity: Number(item.quantity || 1),
                    duration: item.duration || "Full Course",
                    hsn_number: item.hsn_number || "30049099",
                    taxableAmount: item.taxableAmount || 0,
                    cgstAmount: item.cgstAmount || 0,
                    sgstAmount: item.sgstAmount || 0,
                    lineTotal: (Number(item.price || 0) * Number(item.quantity || 1))
                })),

                // Financial Breakdown (Includes exact manual delivery fee entered by pharmacy)
                billSummary: {
                    itemTotal: order.billSummary?.itemTotal || 0,
                    originalItemTotal: order.billSummary?.originalItemTotal || order.billSummary?.itemTotal || 0,
                    comboSavings: order.billSummary?.comboSavings || 0,
                    deliveryCharge: order.billSummary?.deliveryCharge || 0, // 👈 Pharmacy's entered charge
                    taxableTotal: order.billSummary?.taxableTotal || 0,
                    cgstTotal: order.billSummary?.cgstTotal || 0,
                    sgstTotal: order.billSummary?.sgstTotal || 0,
                    totalAmount: order.billSummary?.totalAmount || 0
                },

                paymentInfo: {
                    method: order.paymentMethod,
                    status: order.paymentStatus
                },

                assignedDriver: driverDetails,

                timestamps: {
                    createdAt: order.createdAt,
                    formattedDate: moment(order.createdAt).format('DD MMM YYYY, hh:mm A'),
                    startedAt: order.startedAt || null,
                    arrivedAt: order.arrivedAt || null,
                    deliveredAt: order.deliveredAt || null
                }
            }
        });

    } catch (error) {
        console.error("getPharmacyCreatedOrderDetails Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};
module.exports = { getPharmacyDashboardStats, getPharmacyOrders,getPharmacyRapidOrders, getAvailableDrivers,getPharmacyOrderDetails, assignDriverManual, triggerAutoAssignment,reassignDriverManual,updateOrderStatus,

    submitPharmacistReview,getProviderPrescriptionRequests, getProviderPrescriptionRequestDetails, startPrescriptionReview,rejectPrescriptionRequest,getCancelAndReturnOrders, trackPharmacyDrivers, getPharmacyOrderInvoiceDetails,
     handleReturnRequestAction,approveReturnAndAssignDriver, rejectReturnRequest,confirmStoreReturnReceipt, pharmacyCreateOrder,
    getPharmacyCreatedOrderList, getPharmacyCreatedOrderDetails
 };