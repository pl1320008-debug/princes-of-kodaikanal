require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const multer = require("multer");

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, "data");
const UPLOAD_DIR = path.join(__dirname, "public", "uploads");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

/* JSON BODY + WEBHOOK RAW BODY */

app.use(express.json({
    limit: "2mb",
    verify: (req, res, buf) => {
        if (req.originalUrl.startsWith("/webhook")) {
            req.rawBody = Buffer.from(buf);
        }
    }
}));

app.use(express.static(path.join(__dirname, "public")));

/* ADMIN */

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
console.log("Admin password loaded:", !!ADMIN_PASSWORD);

const sessions = new Set();

const settingsFile = path.join(DATA_DIR, "settings.json");
const bookingsFile = path.join(DATA_DIR, "bookings.json");
const blocksFile = path.join(DATA_DIR, "blocks.json");

const cottages = [
    "regional-residency",
    "hill-heaven-homestay",
    "velan-pleasant"
];

/* WHATSAPP CONFIGURATION */

const VERIFY_TOKEN = process.env.META_VERIFY_TOKEN;

function readJSON(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
        return fallback;
    }
}

function saveJSON(file, data) {
    const temp = file + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(data, null, 2));
    fs.renameSync(temp, file);
}

function validDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) {
        return false;
    }

    const date = new Date(value + "T00:00:00Z");

    return !Number.isNaN(date.getTime()) &&
        date.toISOString().slice(0, 10) === value;
}

function requireAdmin(req, res, next) {
    const token = req.headers.authorization || "";

    if (!sessions.has(token)) {
        return res.status(401).json({
            message: "Please login as admin again."
        });
    }

    next();
}

function validCottage(id) {
    return cottages.includes(id);
}

function calculateAmount(checkin, checkout, weekdayPrice, weekendPrice) {
    const start = new Date(checkin + "T00:00:00");
    const end = new Date(checkout + "T00:00:00");

    let total = 0;
    let nights = 0;

    for (
        let date = new Date(start);
        date < end;
        date.setDate(date.getDate() + 1)
    ) {
        const day = date.getDay();

        const price = (day === 0 || day === 6)
            ? Number(weekendPrice)
            : Number(weekdayPrice);

        if (!Number.isFinite(price) || price <= 0) {
            return null;
        }

        total += price;
        nights++;
    }

    return { total, nights };
}

function effectiveCheckout(booking) {
    return booking.actualCheckout || booking.checkout;
}

function bookingBlocksRoom(booking) {
    return !["Rejected", "Cancelled"].includes(booking.status);
}

function overlaps(start1, end1, start2, end2) {
    return start1 < end2 && end1 > start2;
}

function roomIsUnavailable(cottage, room, checkin, checkout, ignoreId) {
    const bookings = readJSON(bookingsFile, []);
    const blocks = readJSON(blocksFile, []);

    const bookingConflict = bookings.some(booking => {
        if (booking.id === ignoreId) return false;

        if (
            booking.cottage !== cottage ||
            String(booking.room) !== String(room) ||
            !bookingBlocksRoom(booking)
        ) {
            return false;
        }

        return overlaps(
            checkin,
            checkout,
            booking.checkin,
            effectiveCheckout(booking)
        );
    });

    if (bookingConflict) return true;

    return blocks.some(block =>
        block.cottage === cottage &&
        String(block.room) === String(room) &&
        overlaps(checkin, checkout, block.checkin, block.checkout)
    );
}

/* WHATSAPP WEBHOOK VERIFICATION */

app.get("/webhook", (req, res) => {
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];

    if (mode === "subscribe" && token === VERIFY_TOKEN) {
        console.log("WhatsApp webhook verified");
        return res.status(200).send(challenge);
    }

    return res.sendStatus(403);
});

/* WHATSAPP WEBHOOK EVENTS */

app.post("/webhook", (req, res) => {
    const signature = req.headers["x-hub-signature-256"];
    const appSecret = process.env.META_APP_SECRET;

    if (!signature || !appSecret || !req.rawBody) {
        return res.sendStatus(401);
    }

    const expected = "sha256=" +
        crypto.createHmac("sha256", appSecret)
            .update(req.rawBody)
            .digest("hex");

    const receivedBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);

    if (
        receivedBuffer.length !== expectedBuffer.length ||
        !crypto.timingSafeEqual(receivedBuffer, expectedBuffer)
    ) {
        return res.sendStatus(401);
    }

    console.log(
        "WhatsApp webhook received:",
        JSON.stringify(req.body)
    );

    res.sendStatus(200);
});

/* SEND WHATSAPP BOOKING MESSAGE */

async function sendBookingNotification(booking) {
    const token = process.env.META_ACCESS_TOKEN;
    const phoneId = process.env.META_PHONE_NUMBER_ID;
    const adminPhone = process.env.META_ADMIN_PHONE;
    const version = process.env.META_GRAPH_API_VERSION || "v23.0";

    if (!token || !phoneId || !adminPhone) {
        console.log("WhatsApp settings are incomplete");
        return;
    }

    const message =
        "New Cottage Booking!\n\n" +
        "Name: " + booking.name + "\n" +
        "Phone: " + booking.phone + "\n" +
        "Cottage: " + booking.cottage + "\n" +
        "Room: " + booking.room + "\n" +
        "Check-in: " + booking.checkin + "\n" +
        "Check-out: " + booking.checkout + "\n" +
        "Guests: " + booking.guests + "\n" +
        "Nights: " + booking.nights + "\n" +
        "Total: Rs. " + booking.totalAmount + "\n" +
        "Advance: Rs. " + booking.advanceAmount + "\n" +
        "Payment: " + booking.paymentMethod + "\n" +
        "Status: " + booking.status;

    try {
        const response = await fetch(
            `https://graph.facebook.com/${version}/${phoneId}/messages`,
            {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${token}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    messaging_product: "whatsapp",
                    recipient_type: "individual",
                    to: adminPhone,
                    type: "text",
                    text: {
                        preview_url: false,
                        body: message
                    }
                })
            }
        );

        const result = await response.json();

        if (!response.ok) {
            console.error("WhatsApp send failed:", result);
            return;
        }

        console.log("WhatsApp booking notification sent");

    } catch (error) {
        console.error("WhatsApp notification error:", error);
    }
}

/* PHOTO UPLOAD */

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),

    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, crypto.randomUUID() + ext);
    }
});

const upload = multer({
    storage,

    limits: {
        fileSize: 5 * 1024 * 1024,
        files: 20
    },

    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith("image/")) {
            cb(null, true);
        } else {
            cb(new Error("Images only"));
        }
    }
});

/* ADMIN LOGIN */

app.post("/admin-login", (req, res) => {
    const password = String(req.body.password || "");

    if (password !== ADMIN_PASSWORD) {
        return res.status(401).json({
            success: false,
            message: "Wrong admin password"
        });
    }

    const token = crypto.randomBytes(32).toString("hex");
    sessions.add(token);

    res.json({ success: true, token });
});

/* ADMIN LOGOUT */

app.post("/admin-logout", requireAdmin, (req, res) => {
    sessions.delete(req.headers.authorization);
    res.json({ success: true });
});

/* GET SETTINGS */

app.get("/api/settings", (req, res) => {
    res.json(readJSON(settingsFile, {}));
});

/* SAVE SETTINGS */

app.post("/api/settings", requireAdmin, (req, res) => {
    const incoming = req.body || {};
    const current = readJSON(settingsFile, {});
    const updated = {};

    for (const id of cottages) {
        const oldData = current[id] || {};
        const newData = incoming[id] || {};

        updated[id] = {
            ...oldData,
            ...newData,

            rooms: String(newData.rooms ?? oldData.rooms ?? ""),
            weekday: String(newData.weekday ?? oldData.weekday ?? ""),
            weekend: String(newData.weekend ?? oldData.weekend ?? ""),

            weekdayPrice: Number(
                newData.weekdayPrice ?? oldData.weekdayPrice ?? 0
            ),

            weekendPrice: Number(
                newData.weekendPrice ?? oldData.weekendPrice ?? 0
            ),

            advancePercent: Number(
                newData.advancePercent ?? oldData.advancePercent ?? 30
            ),

            photos: Array.isArray(oldData.photos)
                ? oldData.photos
                : []
        };
    }

    saveJSON(settingsFile, updated);

    res.json({
        success: true,
        message: "Cottage settings saved successfully"
    });
});

/* PHOTO UPLOAD */

app.post(
    "/api/photos/:cottage",
    requireAdmin,

    (req, res, next) => {
        if (!validCottage(req.params.cottage)) {
            return res.status(400).json({
                message: "Invalid cottage"
            });
        }

        next();
    },

    upload.array("photos", 20),

    (req, res) => {
        const id = req.params.cottage;
        const settings = readJSON(settingsFile, {});

        if (!settings[id]) {
            settings[id] = {
                rooms: "",
                weekdayPrice: 0,
                weekendPrice: 0,
                advancePercent: 30,
                photos: []
            };
        }

        const oldPhotos = Array.isArray(settings[id].photos)
            ? settings[id].photos
            : [];

        const newPhotos = (req.files || []).map(
            file => "/uploads/" + file.filename
        );

        if (!newPhotos.length) {
            return res.status(400).json({
                message: "Please select photos"
            });
        }

        if (oldPhotos.length + newPhotos.length > 20) {
            for (const file of req.files || []) {
                fs.unlinkSync(file.path);
            }

            return res.status(400).json({
                message: "Maximum 20 photos allowed per cottage"
            });
        }

        settings[id].photos = oldPhotos.concat(newPhotos);
        saveJSON(settingsFile, settings);

        res.json({
            success: true,
            message: "Photos uploaded successfully",
            photos: settings[id].photos
        });
    }
);

/* ROOM AVAILABILITY */

app.get("/api/availability", (req, res) => {
    const { cottage, checkin, checkout } = req.query;

    if (
        !validCottage(cottage) ||
        !validDate(checkin) ||
        !validDate(checkout) ||
        checkout <= checkin
    ) {
        return res.status(400).json({
            message: "Please select valid cottage and dates"
        });
    }

    const settings = readJSON(settingsFile, {});

    const rooms = String(settings[cottage]?.rooms || "")
        .split(",")
        .map(room => room.trim())
        .filter(Boolean);

    const available = rooms.filter(room =>
        !roomIsUnavailable(cottage, room, checkin, checkout)
    );

    res.json({
        cottage,
        checkin,
        checkout,
        rooms: available
    });
});

/* BOOKING REQUEST */

app.post("/api/booking", (req, res) => {
    const {
        name,
        phone,
        cottage,
        room,
        checkin,
        checkout,
        guests,
        paymentMethod
    } = req.body || {};

    if (
        !name || !phone || !cottage || !room ||
        !checkin || !checkout || !guests || !paymentMethod
    ) {
        return res.status(400).json({
            message: "Please complete all fields"
        });
    }

    if (!/^[0-9+\-\s]{10,18}$/.test(String(phone))) {
        return res.status(400).json({
            message: "Please enter a valid phone number"
        });
    }

    if (!validCottage(cottage)) {
        return res.status(400).json({
            message: "Invalid cottage"
        });
    }

    if (
        !validDate(checkin) ||
        !validDate(checkout) ||
        checkout <= checkin
    ) {
        return res.status(400).json({
            message: "Please select valid dates"
        });
    }

    if (!Number.isInteger(Number(guests)) || Number(guests) < 1) {
        return res.status(400).json({
            message: "Please enter a valid guest count"
        });
    }

    if (!["advance", "full", "cash"].includes(paymentMethod)) {
        return res.status(400).json({
            message: "Invalid payment method"
        });
    }

    const settings = readJSON(settingsFile, {});
    const cottageSettings = settings[cottage] || {};

    const roomList = String(cottageSettings.rooms || "")
        .split(",")
        .map(item => item.trim())
        .filter(Boolean);

    if (!roomList.includes(String(room))) {
        return res.status(400).json({
            message: "Please select a valid room"
        });
    }

    const amount = calculateAmount(
        checkin,
        checkout,
        cottageSettings.weekdayPrice,
        cottageSettings.weekendPrice
    );

    if (!amount) {
        return res.status(400).json({
            message: "Admin must set weekday and weekend prices first"
        });
    }

    if (roomIsUnavailable(cottage, room, checkin, checkout)) {
        return res.status(409).json({
            message: "This room is not available for those dates"
        });
    }

    const advancePercent = Math.min(
        100,
        Math.max(0, Number(cottageSettings.advancePercent ?? 30))
    );

    const advanceAmount = Math.round(
        amount.total * advancePercent / 100
    );

    const booking = {
        id: crypto.randomUUID(),
        name: String(name).trim(),
        phone: String(phone).trim(),
        cottage,
        room: String(room),
        checkin,
        checkout,
        actualCheckout: null,
        guests: Number(guests),
        nights: amount.nights,
        totalAmount: amount.total,
        advanceAmount,
        advancePaid: 0,
        balanceAmount: amount.total,
        paymentMethod,

        paymentStatus: paymentMethod === "cash"
            ? "Pay on Arrival"
            : "Not Paid",

        status: "Pending",
        archived: false,
        createdAt: new Date().toISOString()
    };

    const bookings = readJSON(bookingsFile, []);
    bookings.push(booking);

    saveJSON(bookingsFile, bookings);

    /* SEND WHATSAPP NOTIFICATION */

    sendBookingNotification(booking).catch(error => {
        console.error("WhatsApp notification error:", error);
    });

    res.json({
        success: true,
        message: "Booking request received",
        booking
    });
});

/* ADMIN BOOKING LIST */

app.get("/api/admin/bookings", requireAdmin, (req, res) => {
    const bookings = readJSON(bookingsFile, []);
    const showArchived = req.query.archived === "true";

    res.json(bookings.filter(booking =>
        Boolean(booking.archived) === showArchived
    ));
});

/* UPDATE BOOKING */

app.patch("/api/admin/bookings/:id", requireAdmin, (req, res) => {
    const bookings = readJSON(bookingsFile, []);

    const booking = bookings.find(
        item => item.id === req.params.id
    );

    if (!booking) {
        return res.status(404).json({
            message: "Booking not found"
        });
    }

    const {
        status,
        paymentStatus,
        advancePaid,
        actualCheckout,
        archived
    } = req.body || {};

    if (status !== undefined) {
        if (![
            "Pending",
            "Confirmed",
            "Completed",
            "Rejected",
            "Cancelled"
        ].includes(status)) {
            return res.status(400).json({
                message: "Invalid booking status"
            });
        }

        booking.status = status;
    }

    if (actualCheckout !== undefined) {
        if (
            !validDate(actualCheckout) ||
            actualCheckout <= booking.checkin ||
            actualCheckout > booking.checkout
        ) {
            return res.status(400).json({
                message: "Please enter a valid early checkout date"
            });
        }

        booking.actualCheckout = actualCheckout;
        booking.status = "Completed";
    }

    if (advancePaid !== undefined) {
        const paid = Number(advancePaid);

        if (
            !Number.isFinite(paid) ||
            paid < 0 ||
            paid > Number(booking.totalAmount)
        ) {
            return res.status(400).json({
                message: "Invalid paid amount"
            });
        }

        booking.advancePaid = paid;
        booking.balanceAmount = booking.totalAmount - paid;

        if (paid === 0) {
            booking.paymentStatus = "Not Paid";
        } else if (paid >= booking.totalAmount) {
            booking.paymentStatus = "Fully Paid";
        } else {
            booking.paymentStatus = "Partially Paid";
        }
    }

    if (paymentStatus !== undefined) {
        if (![
            "Not Paid",
            "Partially Paid",
            "Fully Paid",
            "Pay on Arrival"
        ].includes(paymentStatus)) {
            return res.status(400).json({
                message: "Invalid payment status"
            });
        }

        booking.paymentStatus = paymentStatus;
    }

    if (archived !== undefined) {
        booking.archived = Boolean(archived);
    }

    saveJSON(bookingsFile, bookings);

    res.json({
        success: true,
        message: "Booking updated",
        booking
    });
});

/* MANUAL ROOM BLOCK */

app.post("/api/admin/blocks", requireAdmin, (req, res) => {
    const {
        cottage,
        room,
        checkin,
        checkout,
        action
    } = req.body || {};

    if (
        !validCottage(cottage) ||
        !room ||
        !validDate(checkin) ||
        !validDate(checkout) ||
        checkout <= checkin
    ) {
        return res.status(400).json({
            message: "Please enter valid room and dates"
        });
    }

    const settings = readJSON(settingsFile, {});

    const rooms = String(settings[cottage]?.rooms || "")
        .split(",")
        .map(item => item.trim());

    if (!rooms.includes(String(room))) {
        return res.status(400).json({
            message: "Invalid room"
        });
    }

    let blocks = readJSON(blocksFile, []);

    if (action === "unblock") {
        blocks = blocks.filter(block =>
            !(
                block.cottage === cottage &&
                String(block.room) === String(room) &&
                overlaps(
                    checkin,
                    checkout,
                    block.checkin,
                    block.checkout
                )
            )
        );

        saveJSON(blocksFile, blocks);

        return res.json({
            success: true,
            message: "Room block removed"
        });
    }

    if (action !== "block") {
        return res.status(400).json({
            message: "Action must be block or unblock"
        });
    }

    if (roomIsUnavailable(cottage, room, checkin, checkout)) {
        return res.status(409).json({
            message: "Room already has a booking or blocked dates"
        });
    }

    blocks.push({
        id: crypto.randomUUID(),
        cottage,
        room: String(room),
        checkin,
        checkout,
        createdAt: new Date().toISOString()
    });

    saveJSON(blocksFile, blocks);

    res.json({
        success: true,
        message: "Room marked as not available"
    });
});

/* LIST ROOM BLOCKS */

app.get("/api/admin/blocks", requireAdmin, (req, res) => {
    res.json(readJSON(blocksFile, []));
});

/* PERMANENT DELETE BOOKING */

app.delete("/api/admin/bookings/:id", requireAdmin, (req, res) => {
    const bookings = readJSON(bookingsFile, []);

    const index = bookings.findIndex(
        item => item.id === req.params.id
    );

    if (index === -1) {
        return res.status(404).json({
            message: "Booking not found"
        });
    }

    bookings.splice(index, 1);
    saveJSON(bookingsFile, bookings);

    res.json({
        success: true,
        message: "Booking permanently deleted"
    });
});

/* HOME PAGE */

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "index.html"));
});

/* ERROR HANDLER */

app.use((error, req, res, next) => {
    console.error(error);

    res.status(400).json({
        message: error.message || "Something went wrong"
    });
});

/* START SERVER */

app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}`);
    console.log("WhatsApp webhook: /webhook");
});

console.log(
    "Admin password length:",
    String(process.env.ADMIN_PASSWORD || "").length
);