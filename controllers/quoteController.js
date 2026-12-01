import pool from "../db.js";
import {
  sendNewQuoteNotification,
  sendCustomerQuoteEmail,
  sendFinalQuoteNotification,
  sendPaymentConfirmation,
  sendInstallationScheduled,
  sendInstallerAssignedEmail,
  sendDeleteQuoteEmail,
  sendInvoiceFullPaymentReceipt,
  decryptParam,
  sendFollowupScheduledEmail,
  sendReviewAndWarrantyEmail,
} from "../utils/emailHelper.js";
import { handleInventoryHoldsOnCompletion } from "../utils/helperFunctions.js";

const now = () => new Date().toISOString().slice(0, 19).replace("T", " ");
const today = () => new Date().toISOString().slice(0, 10);

// --- helper function added outside exports ---
const computeQuoteStatus = (row) => {
  // --- Payment details ---
  const paymentDetails = row.payment_details || [];
  const hasPayment = paymentDetails.length > 0;

  // status & payment_status from the FIRST payment record (quote_payment)
  let paymentStatus = null;
  let payStatus = null;
  if (hasPayment && paymentDetails[0]?.status !== undefined) {
    paymentStatus = paymentDetails[0].status;
    payStatus = paymentDetails[0].payment_status;
  }

  // --- Loop ALL payments → derive paymentStatusValue ---
  let paymentStatusValue = null;
  if (hasPayment) {
    let allConfirmed = true;
    let allPending = true;

    paymentDetails.forEach((payment) => {
      // Skip records missing the payment_status field (matches frontend)
      if (payment.payment_status === undefined || payment.payment_status === null) {
        return;
      }
      if (payment.payment_status == 1) {
        allPending = false;
      } else if (payment.payment_status == 0) {
        allConfirmed = false;
      } else {
        allConfirmed = false;
        allPending = false;
      }
    });

    if (allConfirmed) paymentStatusValue = 1;
    else if (allPending) paymentStatusValue = 0;
    else paymentStatusValue = 0;
  }

  // --- Date flag ---
  const hasInvoiceDate = !!row.invoice_date;

  // --- Priority chain (matches frontend getQuoteStage exactly) ---
  if (row.status == 1) return "Created";
  if (paymentStatusValue == 1 && paymentStatus == 1) return "Fully Paid";
  if (paymentStatusValue != 1 && paymentStatus == 0 && hasInvoiceDate) return "Invoice Sent - Awaiting Confirmation";
  if (hasInvoiceDate) return "Invoice Sent";
  if (paymentStatus == 0 && paymentStatusValue == 1 && payStatus != null) return "Confirmed - Deposit Paid";
  if (paymentStatus == 0 && hasPayment && paymentStatusValue != 1) return "Confirmed - Awaiting Payment";
  if (paymentStatus === null && row.status == 3) return "Sent";
  if (row.status == 3) return "Sent";
  if (row.status == 2) return "Pending Approval";
  if (row.status == 4) return "Cancelled";
  return "Unknown Status";
};

// Internal function to get filtered list
const getFilteredQuotesList = async (req) => {
  const { user_id, role, search, salesman, date, installation_date, sort_by, sort_order } = req.query;

  // Whitelist of allowed sort columns to prevent SQL injection
  const SORT_COLUMN_MAP = {
    quote_id: "quote_tbl.quote_id",
    installation_date: "quote_tbl.installation_date",
    created_at: "quote_tbl.created_at",
    customer_name: "quote_tbl.fname",
    discount: "COALESCE(CAST(NULLIF(quote_tbl.discount_percentage, '') AS DECIMAL(10,4)), 0)",
    discount_percentage: "COALESCE(CAST(NULLIF(quote_tbl.discount_percentage, '') AS DECIMAL(10,4)), 0)",
    total: "COALESCE(CAST(NULLIF(quote_tbl.main_total, '') AS DECIMAL(10,2)), 0)",
  };

  // Select only necessary slim columns (no heavy blobs)
  let query = `
    SELECT
      quote_tbl.quote_id, quote_tbl.quote_no, quote_tbl.user_id, quote_tbl.fname, quote_tbl.lname, quote_tbl.email, quote_tbl.phone,
      quote_tbl.address, quote_tbl.city, quote_tbl.state, quote_tbl.country, quote_tbl.post_code,
      quote_tbl.discount_percentage,
      quote_tbl.main_total, quote_tbl.status, quote_tbl.created_at,
      quote_tbl.installation_date, quote_tbl.installer_id, quote_tbl.invoice_date,
      quote_tbl.sanction_reason, quote_tbl.sanction_notes, quote_tbl.followup_date,
      CONCAT(user_tbl.fname,' ',user_tbl.lname) as salesman,
      (SELECT GROUP_CONCAT(CONCAT(fname, ' ', lname) SEPARATOR ', ') FROM user_tbl WHERE JSON_CONTAINS(quote_tbl.installer_id, JSON_QUOTE(CAST(user_tbl.user_id AS CHAR)))) as installer_name,
      COALESCE(SUM(annotation_image_tbl.total_numerical_box), 0) as total_numerical_box,
      GROUP_CONCAT(DISTINCT annotation_image_tbl.color ORDER BY annotation_image_tbl.color SEPARATOR ', ') as colors
    FROM quote_tbl
    JOIN user_tbl ON user_tbl.user_id = quote_tbl.user_id
    LEFT JOIN annotation_image_tbl ON annotation_image_tbl.quote_id = quote_tbl.quote_id
  `;
  const params = [];
  let conditions = ["quote_tbl.status != 5"];

  if (role && role != 1) {
    conditions.push("user_tbl.user_id = ?");
    params.push(user_id);
  }

  if (search) {
    conditions.push(`(
      quote_tbl.quote_no LIKE ? OR
      quote_tbl.fname LIKE ? OR
      quote_tbl.lname LIKE ? OR
      quote_tbl.email LIKE ? OR
      quote_tbl.phone LIKE ? OR
      quote_tbl.address LIKE ? OR
      quote_tbl.city LIKE ? OR
      quote_tbl.state LIKE ? OR
      quote_tbl.country LIKE ? OR
      quote_tbl.post_code LIKE ?
    )`);
    const searchVal = `%${search}%`;
    for (let i = 0; i < 10; i++) params.push(searchVal);
  }

  if (date) {
    // Check both created_at and installation_date as per previous frontend logic
    conditions.push(`(DATE(quote_tbl.created_at) = ? OR DATE(quote_tbl.installation_date) = ?)`);
    params.push(date, date);
  }

  if (installation_date) {
    conditions.push(`DATE(quote_tbl.installation_date) = ?`);
    params.push(installation_date);
  }

  if (salesman && salesman !== 'all') {
    conditions.push(`CONCAT(user_tbl.fname, ' ', user_tbl.lname) = ?`);
    params.push(salesman);
  }

  query += " WHERE " + conditions.join(" AND ");
  query += " GROUP BY quote_tbl.quote_id";

  // Build ORDER BY clause from whitelisted sort params
  const resolvedCol = SORT_COLUMN_MAP[sort_by] || SORT_COLUMN_MAP.quote_id;
  const resolvedDir = sort_order === "asc" ? "ASC" : "DESC";

  if (sort_by === "installation_date") {
    // Push NULLs (Not Scheduled) to the bottom regardless of sort direction
    query += ` ORDER BY ${resolvedCol} IS NULL, ${resolvedCol} ${resolvedDir}, quote_tbl.quote_id DESC`;
  } else if (sort_by === "quote_id") {
    query += ` ORDER BY ${resolvedCol} ${resolvedDir}`;
  } else {
    query += ` ORDER BY ${resolvedCol} ${resolvedDir}, quote_tbl.quote_id DESC`;
  }

  const [quotes] = await pool.query(query, params);

  if (quotes.length === 0) {
    return [];
  }

  // Fetch payments for attached filtering
  const quoteIds = quotes.map((q) => q.quote_id);
  const [allPayments] = await pool.query(
    `SELECT quote_payment.*, online_payment_details.etransfer_image,
      online_payment_details.payment_method,
      online_payment_details.status as payment_status
     FROM quote_payment
     LEFT JOIN online_payment_details ON online_payment_details.payment_id = quote_payment.payment_id
     WHERE quote_payment.quote_id IN (?)`,
    [quoteIds]
  );

  const paymentsByQuoteId = {};
  for (const payment of allPayments) {
    if (!paymentsByQuoteId[payment.quote_id]) paymentsByQuoteId[payment.quote_id] = [];
    paymentsByQuoteId[payment.quote_id].push(payment);
  }

  for (const quote of quotes) {
    quote.payment_details = paymentsByQuoteId[quote.quote_id] || [];
  }

  return quotes;
};

// GET /quote/manage_quote
export const manage_quote = async (req, res) => {
  try {
    const { status, page = 1, limit = 10 } = req.query;

    let quotes = await getFilteredQuotesList(req);

    // Apply status filter in memory
    if (status) {
      quotes = quotes.filter(q => computeQuoteStatus(q) === status);
    }

    const total = quotes.length;
    const parsedPage = parseInt(page);
    const parsedLimit = parseInt(limit);
    const totalPages = Math.ceil(total / parsedLimit);
    const offset = (parsedPage - 1) * parsedLimit;

    const paginatedQuotes = quotes.slice(offset, offset + parsedLimit);

    return res.status(200).json({
      success: true,
      data: paginatedQuotes,
      pagination: { total, page: parsedPage, limit: parsedLimit, totalPages }
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// GET /quote/manage_quote_export
export const manage_quote_export = async (req, res) => {
  try {
    const { status } = req.query;

    let quotes = await getFilteredQuotesList(req);

    // Apply status filter in memory
    if (status) {
      quotes = quotes.filter(q => computeQuoteStatus(q) === status);
    }

    return res.status(200).json({ success: true, data: quotes });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// GET /quote/get_product_data
export const getProductdata = async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT * FROM product_tbl WHERE type = 1 AND status = 1 ORDER BY product_id DESC"
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// GET /quote/get_colors
export const getColor = async (req, res) => {
  try {
    const [rows] = await pool.query("SELECT * FROM color_tbl");
    return res.status(200).json({ success: true, data: rows });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// GET /quote/get_provinces
export const getProvince = async (req, res) => {
  try {
    const [rows] = await pool.query("SELECT * FROM taxrates");
    return res.status(200).json({ success: true, data: rows });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/add_quote_process
export const add_quote_process = async (req, res) => {
  try {
    const {
      user_id, customer_id, fname, lname, email, phone,
      street, city, state, country, post_code,
      product_data, custom_product_data,
      total_controller_price, total_feet_price,
      discount_percentage, gst_percentage, gst, main_total,
      notes, adminnotes, payment_notes, annotation_data,
      easy_plug_notes, controller_notes,
    } = req.body;

    // product_data / custom_product_data may arrive as JSON strings (multipart) or arrays (JSON body)
    const parseField = (val) => {
      if (!val) return [];
      if (typeof val === "string") return JSON.parse(val);
      return val;
    };

    const data = {
      user_id,
      customer_id: customer_id || null,
      fname,
      lname,
      email,
      phone,
      address: street,
      city,
      state,
      country,
      post_code,
      product_data: JSON.stringify(parseField(product_data)),
      custom_product_data: JSON.stringify(parseField(custom_product_data)),
      total_controller_price: total_controller_price || 0,
      total_feet_price: total_feet_price || 0,
      discount_percentage: discount_percentage || 0,
      gst_percentage: gst_percentage || 0,
      gst: gst || 0,
      main_total: main_total || 0,
      notes: notes || "",
      adminnotes: adminnotes || "",
      payment_notes: payment_notes || "",
      customer_visible: "yes",
      status: 1,
      warranty_version: "new",
      created_at: now(),
      discount_excludes_controller: 1,
    };

    const [result] = await pool.query("INSERT INTO quote_tbl SET ?", [data]);

    if (result.affectedRows > 0) {
      const quote_id = result.insertId;
      const year = new Date().getFullYear().toString().slice(2);
      const quote_no = `QTE${year}00${quote_id}`;
      await pool.query("UPDATE quote_tbl SET quote_no = ? WHERE quote_id = ?", [quote_no, quote_id]);

      // Insert annotation rows + uploaded images (mirrors insert_annotation_data_new)
      const annotations = parseField(annotation_data);
      const files = req.files || [];

      for (let i = 0; i < annotations.length; i++) {
        const ann = annotations[i];
        const index = i + 1; // 1-based to match PHP field naming

        const ann_row = {
          quote_id,
          identify_image_name: ann.identify_image_name || "",
          sft_count: ann.sft_count || 0,
          divide: ann.divide || 0,
          total_numerical_box: ann.total_numerical_box || 0,
          unit_price: ann.unit_price || 0,
          total_amount: ann.total_amount || 0,
          no_peaks: ann.no_peaks || 0,
          no_jumper: ann.no_jumper || 0,
          color: ann.color || "",
          required: ann.required || "",
          created_at: now(),
        };

        const [ann_result] = await pool.query("INSERT INTO annotation_image_tbl SET ?", [ann_row]);
        const annotation_image_id = ann_result.insertId;

        // Match uploaded files for this annotation index
        // preview-image_N_*  → drawnLines
        // preview-image-edit_N_* → fullyEdited
        const image_batch = files
          .filter((f) =>
            f.fieldname.startsWith(`preview-image-edit_${index}_`) ||
            f.fieldname.startsWith(`preview-image_${index}_`)
          )
          .map((f) => [
            quote_id,
            annotation_image_id,
            `uploads/${f.filename}`,
            f.fieldname.startsWith(`preview-image-edit_${index}_`) ? "fullyEdited" : "drawnLines",
            now(),
          ]);

        if (image_batch.length > 0) {
          await pool.query(
            "INSERT INTO quote_images_tbl (quote_id, annotation_image_id, image_url, type, created_at) VALUES ?",
            [image_batch]
          );
        }
      }

      // ── Insert access images/notes (Easy Plug & Controller) into access_image_tbl ──
      const accessTypes = [
        { type: "plug", notes: easy_plug_notes, filePrefix: "access_image_plug_" },
        { type: "controller", notes: controller_notes, filePrefix: "access_image_controller_" },
      ];
      for (const at of accessTypes) {
        const accessFiles = files.filter((f) => f.fieldname.startsWith(at.filePrefix));
        if (accessFiles.length > 0) {
          // data_type = 1 (images), data = JSON array of file paths
          const paths = accessFiles.map((f) => `uploads/${f.filename}`);
          await pool.query("INSERT INTO access_image_tbl SET ?", [{
            quote_id,
            access_type: at.type,
            data: JSON.stringify(paths),
            data_type: 1,
            created_at: now(),
          }]);
        } else if (at.notes) {
          // data_type = 2 (notes), data = plain text
          await pool.query("INSERT INTO access_image_tbl SET ?", [{
            quote_id,
            access_type: at.type,
            data: at.notes,
            data_type: 2,
            created_at: now(),
          }]);
        }
      }

      return res.status(200).json({ success: true, status_code: "1", message: "Quote added successful.", quote_id, quote_no });
    } else {
      return res.status(200).json({ success: false, status_code: "0", message: "failed." });
    }
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// GET /quote/view_quote/:quote_id
export const view_quote = async (req, res) => {
  try {
    const { quote_id } = req.params;

    const [[quote]] = await pool.query(
      "SELECT * FROM quote_tbl WHERE quote_id = ?",
      [quote_id]
    );
    if (!quote) return res.status(404).json({ success: false, message: "Quote not found" });

    if (quote.customer_id) {
      const [[customer]] = await pool.query(
        "SELECT company_name FROM customer_tbl WHERE cust_id = ?",
        [quote.customer_id]
      );
      if (customer) {
        quote.customer_company_name = customer.company_name || "";
      }
    }

    const discount = quote.discount_percentage;
    const discountBase = quote.discount_excludes_controller ? quote.total_feet_price : (quote.total_controller_price + quote.total_feet_price);
    quote.discount_amount = discountBase * discount / 100;

    const [access_image] = await pool.query(
      "SELECT * FROM access_image_tbl WHERE quote_id = ?", [quote_id]
    );
    quote.access_image = access_image;

    const [annotation_image] = await pool.query(
      "SELECT * FROM annotation_image_tbl WHERE quote_id = ?", [quote_id]
    );
    for (const row of annotation_image) {
      const [images] = await pool.query(
        "SELECT * FROM quote_images_tbl WHERE annotation_image_id = ? ",
        [row.annotation_image_id]
      );
      row.images = images;
    }
    quote.annotation_image = annotation_image;

    quote.products = JSON.parse(quote.product_data || "[]");
    for (const product of quote.products) {
      const [[pd]] = await pool.query(
        "SELECT product_description, price FROM product_tbl WHERE product_title = ?",
        [product.product]
      );
      product.product_description = pd?.product_description || "";
      product.price = pd?.price || "";
    }

    quote.custom_product_data = JSON.parse(quote.custom_product_data || "[]");
    quote.extra_work_data = quote.extra_work_data ? JSON.parse(quote.extra_work_data) : [];

    const [[payment_details]] = await pool.query(
      `SELECT quote_payment.*, online_payment_details.etransfer_image,
        online_payment_details.payment_method,
        online_payment_details.status as payment_status
       FROM quote_payment
       LEFT JOIN online_payment_details ON online_payment_details.payment_id = quote_payment.payment_id
       WHERE quote_payment.quote_id = ?
       ORDER BY online_payment_details.online_payment_id DESC LIMIT 1`,
      [quote_id]
    );
    quote.payment_details = payment_details || null;

    // Parse warranty_data JSON if present
    if (quote.warranty_data && typeof quote.warranty_data === "string") {
      try { quote.warranty_data = JSON.parse(quote.warranty_data); } catch { quote.warranty_data = null; }
    }

    // Parse unchecked_items_data JSON if present
    if (quote.unchecked_items_data && typeof quote.unchecked_items_data === "string") {
      try { quote.unchecked_items_data = JSON.parse(quote.unchecked_items_data); } catch { quote.unchecked_items_data = null; }
    }

    return res.status(200).json({ success: true, data: quote });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// GET /quote/view_quote_by_token/:token
// Decrypts AES-encrypted quote_no from email links, looks up quote, returns same format as view_quote
export const view_quote_by_token = async (req, res) => {
  try {
    const { token } = req.params;
    let quote_no;
    try {
      quote_no = decryptParam(token);
    } catch (e) {
      return res.status(400).json({ success: false, message: "Invalid or expired token" });
    }

    // Find quote_id from quote_no
    const [[found]] = await pool.query(
      "SELECT quote_id FROM quote_tbl WHERE quote_no = ?",
      [quote_no]
    );
    if (!found) return res.status(404).json({ success: false, message: "Quote not found" });

    // Reuse the same logic as view_quote by forwarding to it
    req.params.quote_id = found.quote_id;
    return view_quote(req, res);
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// GET /quote/view_quote_payment/:quote_id
export const view_quote_payment = async (req, res) => {
  try {
    const { quote_id } = req.params;
    const [rows] = await pool.query(
      "SELECT * FROM online_payment_details WHERE quote_id = ?",
      [quote_id]
    );
    return res.status(200).json({ success: true, data: rows });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// GET /quote/edit_quote/:quote_id
export const edit_quote = async (req, res) => {
  try {
    const { quote_id } = req.params;

    const [[quote]] = await pool.query(
      "SELECT * FROM quote_tbl WHERE quote_id = ?", [quote_id]
    );
    if (!quote) return res.status(404).json({ success: false, message: "Quote not found" });

    if (quote.customer_id) {
      const [[customer]] = await pool.query(
        "SELECT email_json FROM customer_tbl WHERE cust_id = ?", [quote.customer_id]
      );
      if (customer && customer.email_json) {
        quote.customer_email_json = customer.email_json;
      }
    }

    // Access images (plug and controller)
    const [[access_image_plug]] = await pool.query(
      "SELECT * FROM access_image_tbl WHERE quote_id = ? AND access_type = 'plug'", [quote_id]
    );
    if (access_image_plug && access_image_plug.data_type == 1 && typeof access_image_plug.data === "string") {
      try { access_image_plug.data = JSON.parse(access_image_plug.data); } catch (e) { }
    }
    quote.access_image_plug = access_image_plug || null;

    const [[access_image_controller]] = await pool.query(
      "SELECT * FROM access_image_tbl WHERE quote_id = ? AND access_type = 'controller'", [quote_id]
    );
    if (access_image_controller && access_image_controller.data_type == 1 && typeof access_image_controller.data === "string") {
      try { access_image_controller.data = JSON.parse(access_image_controller.data); } catch (e) { }
    }
    quote.access_image_controller = access_image_controller || null;

    // Annotation images with nested images
    const [annotation_image] = await pool.query(
      "SELECT * FROM annotation_image_tbl WHERE quote_id = ?", [quote_id]
    );
    for (const row of annotation_image) {
      const [images] = await pool.query(
        "SELECT * FROM quote_images_tbl WHERE annotation_image_id = ?",
        [row.annotation_image_id]
      );
      row.images = images;
    }
    quote.annotation_image = annotation_image;

    // Enrich products with product_description and price
    quote.products = JSON.parse(quote.product_data || "[]");
    for (let i = 0; i < quote.products.length; i++) {
      const [[pd]] = await pool.query(
        "SELECT product_description, price FROM product_tbl WHERE product_title = ?",
        [quote.products[i].product]
      );
      quote.products[i].product_description = pd?.product_description || "";
      quote.products[i].price = pd?.price || "";
    }

    quote.custom_product_data = JSON.parse(quote.custom_product_data || "[]");

    const [products] = await pool.query("SELECT * FROM product_tbl WHERE type = 1 AND status = 1 ORDER BY product_id DESC");
    const [colors] = await pool.query("SELECT * FROM color_tbl");
    const [provinces] = await pool.query("SELECT * FROM taxrates");

    return res.status(200).json({
      success: true,
      data: { quote, products, colors, provinces },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/edit_quote_process
export const edit_quote_process = async (req, res) => {
  try {
    const {
      quote_id, fname, lname, email, email_json, phone,
      street, city, state, country, post_code,
      product_data, custom_product_data,
      total_controller_price, total_feet_price,
      discount_percentage, gst_percentage, gst, main_total,
      notes, adminnotes, payment_notes, annotation_data,
      easy_plug_notes, controller_notes,
      discount_excludes_controller,
    } = req.body;

    const parseField = (val) => {
      if (!val) return [];
      if (typeof val === "string") return JSON.parse(val);
      return val;
    };

    // Capture old main_total before updating (for payment recalculation), customer_id, and total_extra_work
    const [[old_quote]] = await pool.query(
      "SELECT main_total, customer_id, total_extra_work FROM quote_tbl WHERE quote_id = ?", [quote_id]
    );
    const old_main_total = parseFloat(old_quote?.main_total || 0);

    // Sync email and email_json to customer_tbl if customer_id exists
    if (old_quote && old_quote.customer_id) {
      await pool.query(
        "UPDATE customer_tbl SET email = ?, email_json = ? WHERE cust_id = ?",
        [email, email_json || null, old_quote.customer_id]
      );
    }

    const data = {
      fname, lname, email, phone,
      address: street,
      city, state, country, post_code,
      product_data: JSON.stringify(parseField(product_data)),
      custom_product_data: JSON.stringify(parseField(custom_product_data)),
      total_controller_price: total_controller_price || 0,
      total_feet_price: total_feet_price || 0,
      discount_percentage: discount_percentage || 0,
      gst_percentage: gst_percentage || 0,
      gst: gst || 0,
      main_total: main_total || 0,
      notes: notes || "",
      adminnotes: adminnotes || "",
      payment_notes: payment_notes || "",
      customer_visible: "yes",
      discount_excludes_controller: discount_excludes_controller === "1" ? 1 : 0,
    };

    // Recalculate gst and main_total to include existing extra work (edit form doesn't include it)
    const existingExtraWork = parseFloat(old_quote?.total_extra_work || 0);
    if (existingExtraWork !== 0) {
      const feetPrice = parseFloat(data.total_feet_price || 0);
      const controllerPrice = parseFloat(data.total_controller_price || 0);
      const discPct = parseFloat(data.discount_percentage || 0);
      const discBase = data.discount_excludes_controller ? feetPrice : (controllerPrice + feetPrice);
      const discountAmt = (discBase * discPct) / 100;
      const taxableBase = controllerPrice + feetPrice - discountAmt + existingExtraWork;
      const gstPct = parseFloat(data.gst_percentage || 0);
      const recalcGst = (taxableBase * gstPct) / 100;
      data.gst = parseFloat(recalcGst.toFixed(2));
      data.main_total = parseFloat((taxableBase + recalcGst).toFixed(2));
    }
    const [result] = await pool.query(
      "UPDATE quote_tbl SET ? WHERE quote_id = ?",
      [data, quote_id]
    );

    // Recalculate pending payment if main_total changed
    const new_main_total = parseFloat(data.main_total || 0);
    if (old_main_total !== new_main_total) {
      const [[payment_record]] = await pool.query(
        "SELECT * FROM quote_payment WHERE quote_id = ?", [quote_id]
      );
      if (payment_record) {
        const [[confirmed_row]] = await pool.query(
          "SELECT COALESCE(SUM(amount), 0) as total FROM online_payment_details WHERE quote_id = ? AND status = 1",
          [quote_id]
        );
        let confirmed = parseFloat(confirmed_row?.total || 0);
        if (!confirmed) {
          confirmed = parseFloat(payment_record.part_payment_amount || 0);
        }
        let new_pending = parseFloat((new_main_total - confirmed).toFixed(2));
        if (new_pending < 0) new_pending = 0;
        const payment_status = new_pending <= 0 ? 1 : 0;
        await pool.query(
          "UPDATE quote_payment SET pending_payment_amount = ?, status = ? WHERE quote_id = ?",
          [new_pending, payment_status, quote_id]
        );
      }
    }

    // Edit annotation data (mirrors PHP edit_annotation_data_new__)
    const annotations = parseField(annotation_data);
    const files = req.files || [];

    // Get existing annotation IDs for this quote
    const [existing_annotations] = await pool.query(
      "SELECT annotation_image_id FROM annotation_image_tbl WHERE quote_id = ?", [quote_id]
    );
    const existing_annotation_ids = existing_annotations.map((r) => r.annotation_image_id);
    const processed_annotation_ids = [];
    const image_data_batch = [];

    for (let i = 0; i < annotations.length; i++) {
      const ann = annotations[i];
      const index = i + 1; // 1-based to match file field naming

      const ann_row = {
        quote_id,
        identify_image_name: ann.identify_image_name || "",
        sft_count: ann.sft_count || 0,
        divide: ann.divide || 0,
        total_numerical_box: ann.total_numerical_box || 0,
        unit_price: ann.unit_price || 0,
        total_amount: ann.total_amount || 0,
        no_peaks: ann.no_peaks || 0,
        no_jumper: ann.no_jumper || 0,
        color: ann.color || "",
        required: ann.required || "",
        created_at: now(),
      };

      let current_annotation_id;
      if (ann.annotation_image_id) {
        // UPDATE existing annotation
        await pool.query(
          "UPDATE annotation_image_tbl SET ? WHERE annotation_image_id = ?",
          [ann_row, ann.annotation_image_id]
        );
        current_annotation_id = ann.annotation_image_id;
      } else {
        // INSERT new annotation
        const [ann_result] = await pool.query("INSERT INTO annotation_image_tbl SET ?", [ann_row]);
        current_annotation_id = ann_result.insertId;
      }
      processed_annotation_ids.push(current_annotation_id);

      // Existing images to keep (passed in annotation_data as existing_images array)
      const existing_images = ann.existing_images || [];
      for (const img of existing_images) {
        image_data_batch.push([quote_id, current_annotation_id, img.image_url, img.type, now()]);
      }

      // New uploaded files for this annotation index
      const new_files = files.filter((f) =>
        f.fieldname.startsWith(`preview-image-edit_${index}_`) ||
        f.fieldname.startsWith(`preview-image_${index}_`)
      );
      for (const f of new_files) {
        image_data_batch.push([
          quote_id,
          current_annotation_id,
          `uploads/${f.filename}`,
          f.fieldname.startsWith(`preview-image-edit_${index}_`) ? "fullyEdited" : "drawnLines",
          now(),
        ]);
      }
    }

    // Delete annotations that were removed
    const deleted_ids = existing_annotation_ids.filter(
      (id) => !processed_annotation_ids.includes(id)
    );
    if (deleted_ids.length > 0) {
      await pool.query("DELETE FROM quote_images_tbl WHERE annotation_image_id IN (?)", [deleted_ids]);
      await pool.query("DELETE FROM annotation_image_tbl WHERE annotation_image_id IN (?)", [deleted_ids]);
    }

    // Replace images for processed annotations: delete old, insert new+kept
    if (image_data_batch.length > 0) {
      const updated_ann_ids = [...new Set(image_data_batch.map((r) => r[1]))];
      await pool.query("DELETE FROM quote_images_tbl WHERE annotation_image_id IN (?)", [updated_ann_ids]);
      await pool.query(
        "INSERT INTO quote_images_tbl (quote_id, annotation_image_id, image_url, type, created_at) VALUES ?",
        [image_data_batch]
      );
    }

    // ── Update access images/notes (Easy Plug & Controller) in access_image_tbl ──
    const accessTypes = [
      { type: "plug", notes: easy_plug_notes, filePrefix: "access_image_plug_" },
      { type: "controller", notes: controller_notes, filePrefix: "access_image_controller_" },
    ];
    for (const at of accessTypes) {
      const accessFiles = files.filter((f) => f.fieldname.startsWith(at.filePrefix) && !f.fieldname.endsWith("_existing"));
      // Read existing paths that frontend tells us to keep
      const existingRaw = req.body[`${at.filePrefix}existing`];
      let existingPaths = [];
      if (existingRaw) {
        try { existingPaths = JSON.parse(existingRaw); } catch (e) { existingPaths = []; }
      }

      // Delete existing row for this quote_id + access_type
      await pool.query(
        "DELETE FROM access_image_tbl WHERE quote_id = ? AND access_type = ?",
        [quote_id, at.type]
      );

      // Merge existing paths with new uploaded file paths
      const newPaths = accessFiles.map((f) => `uploads/${f.filename}`);
      const allPaths = [...existingPaths, ...newPaths];

      if (allPaths.length > 0) {
        // data_type = 1 (images), data = JSON array of file paths
        await pool.query("INSERT INTO access_image_tbl SET ?", [{
          quote_id,
          access_type: at.type,
          data: JSON.stringify(allPaths),
          data_type: 1,
          created_at: now(),
        }]);
      } else if (at.notes) {
        // data_type = 2 (notes), data = plain text
        await pool.query("INSERT INTO access_image_tbl SET ?", [{
          quote_id,
          access_type: at.type,
          data: at.notes,
          data_type: 2,
          created_at: now(),
        }]);
      }
    }

    if (result.affectedRows > 0) {
      return res.status(200).json({ success: true, status_code: "1", message: "Quote Edit sucessfully." });
    } else {
      return res.status(200).json({ success: false, status_code: "0", message: "failed." });
    }
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/send_for_approval
// Body: { quote_id }
export const send_for_approval = async (req, res) => {
  try {
    const { quote_id } = req.body;
    const [result] = await pool.query(
      "UPDATE quote_tbl SET status = 2 WHERE quote_id = ?", [quote_id]
    );
    if (result.affectedRows > 0) {
      sendNewQuoteNotification(quote_id).catch(() => { });
      return res.status(200).json({ success: true, status_code: 1, message: "Quote send successful." });
    } else {
      return res.status(200).json({ success: false, status_code: 0, message: "Something went wrong!" });
    }
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/send_for_approve
// Body: { quote_id }
export const send_for_approve = async (req, res) => {
  try {
    const { quote_id } = req.body;
    const [result] = await pool.query(
      "UPDATE quote_tbl SET status = 3 WHERE quote_id = ?", [quote_id]
    );
    if (result.affectedRows > 0) {
      sendCustomerQuoteEmail(quote_id).catch(() => { });
      return res.status(200).json({ success: true, status_code: 1, message: "Quote approve successful." });
    } else {
      return res.status(200).json({ success: false, status_code: 0, message: "Something went wrong!" });
    }
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/delete_quote
// Body: { quote_id }
export const delete_quote = async (req, res) => {
  try {
    const { quote_id } = req.body;
    const [result] = await pool.query(
      "UPDATE quote_tbl SET status = 5 WHERE quote_id = ?", [quote_id]
    );
    if (result.affectedRows > 0) {
      handleInventoryHoldsOnCompletion(quote_id, 'RELEASE').catch(() => { });
      sendDeleteQuoteEmail(quote_id).catch(() => { });
      return res.status(200).json({ success: true, status_code: "1", message: "Quote deleted successfully." });
    } else {
      return res.status(200).json({ success: false, status_code: "0", message: "failed." });
    }
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/set_payment_option
// Body: { quote_id, payment_type, payment_percentage, amount, pendingPaymentAmount, payment_methods }
export const set_payment_option = async (req, res) => {
  try {
    const { quote_id, payment_type, payment_percentage, amount, pendingPaymentAmount, payment_methods } = req.body;

    const payment_data = {
      quote_id,
      payment_type,
      payment_percentage: payment_type == 1 ? "100" : payment_percentage,
      part_payment_amount: amount,
      pending_payment_amount: payment_type == 1 ? "0" : pendingPaymentAmount,
      select_payment_methods: payment_methods,
    };

    const [[existing]] = await pool.query(
      "SELECT * FROM quote_payment WHERE quote_id = ?", [quote_id]
    );

    let result;
    if (existing) {
      [result] = await pool.query(
        "UPDATE quote_payment SET ? WHERE quote_id = ?", [payment_data, quote_id]
      );
      if (result.affectedRows > 0) {
        return res.status(200).json({ success: true, status_code: "1", message: "Payment option Edit sucessfully." });
      } else {
        return res.status(200).json({ success: false, status_code: "0", message: "failed." });
      }
    } else {
      payment_data.created_at = now();
      [result] = await pool.query("INSERT INTO quote_payment SET ?", [payment_data]);
      if (result.affectedRows > 0) {
        return res.status(200).json({ success: true, status_code: 1, message: "Payment option set successful." });
      } else {
        return res.status(200).json({ success: false, status_code: 0, message: "Something went wrong!" });
      }
    }
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/add_extra_work_process
// Body: { quote_id, extra_work_data (array), gst, total_extra_work, main_total }
export const add_extra_work_process = async (req, res) => {
  try {
    const { quote_id, extra_work_data, gst, total_extra_work, main_total } = req.body;

    const data = {
      extra_work_data: JSON.stringify(extra_work_data || []),
      gst,
      total_extra_work,
      main_total,
    };

    const [result] = await pool.query(
      "UPDATE quote_tbl SET ? WHERE quote_id = ?", [data, quote_id]
    );

    // Recalculate pending payment since main_total changed
    const new_main_total = parseFloat(main_total || 0);
    const [[payment_record]] = await pool.query(
      "SELECT * FROM quote_payment WHERE quote_id = ?", [quote_id]
    );
    if (payment_record) {
      const [[confirmed_row]] = await pool.query(
        "SELECT COALESCE(SUM(amount), 0) as total FROM online_payment_details WHERE quote_id = ? AND status = 1",
        [quote_id]
      );
      let confirmed = parseFloat(confirmed_row?.total || 0);
      if (!confirmed) {
        confirmed = parseFloat(payment_record.part_payment_amount || 0);
      }
      let new_pending = parseFloat((new_main_total - confirmed).toFixed(2));
      if (new_pending < 0) new_pending = 0;
      const payment_status = new_pending <= 0 ? 1 : 0;
      await pool.query(
        "UPDATE quote_payment SET pending_payment_amount = ?, status = ? WHERE quote_id = ?",
        [new_pending, payment_status, quote_id]
      );
    }

    if (result.affectedRows > 0) {
      return res.status(200).json({ success: true, status_code: "1", message: "Extra work added sucessfully." });
    } else {
      return res.status(200).json({ success: false, status_code: "0", message: "failed." });
    }
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/send_final_quote
// Body: { quote_id, send_email }
export const send_final_quote = async (req, res) => {
  try {
    const { quote_id, send_email } = req.body;
    await pool.query(
      "UPDATE quote_tbl SET invoice_date = ? WHERE quote_id = ?", [today(), quote_id]
    );

    sendFinalQuoteNotification(quote_id, send_email !== false).catch(() => { });

    return res.status(200).json({ success: true, status_code: 1, message: "Final Invoice send successful." });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/resend_invoice
// Body: { quote_id, send_email }
export const resend_invoice = async (req, res) => {
  try {
    const { quote_id, send_email } = req.body;
    sendFinalQuoteNotification(quote_id, send_email !== false).catch(() => { });
    return res.status(200).json({ success: true, status_code: 1, message: "Final Invoice resent successfully." });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/resend_quote
// Body: { quote_id }
export const resend_quote = async (req, res) => {
  try {
    const { quote_id } = req.body;
    sendCustomerQuoteEmail(quote_id).catch(() => { });
    return res.status(200).json({ success: true, status_code: 1, message: "Resend Quote successful." });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/update_quote
// Body: { quote_id }
export const update_quote = async (req, res) => {
  try {
    const { quote_id } = req.body;
    sendCustomerQuoteEmail(quote_id, true).catch(() => { });
    return res.status(200).json({ success: true, status_code: 1, message: "updated Quote resend successful." });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/payment_receive
// Body: { quote_id, online_payment_id, maintotal, amount }
export const payment_receive = async (req, res) => {
  try {
    const { quote_id, online_payment_id, maintotal, amount } = req.body;

    // Mark online payment as confirmed
    await pool.query(
      "UPDATE online_payment_details SET amount = ?, status = 1 WHERE online_payment_id = ?",
      [amount, online_payment_id]
    );

    // Sum all confirmed payments for this quote
    const [[{ confirmed }]] = await pool.query(
      "SELECT COALESCE(SUM(amount), 0) as confirmed FROM online_payment_details WHERE quote_id = ? AND status = 1",
      [quote_id]
    );

    const pending_payment_amount = Math.max(0, parseFloat((maintotal - confirmed).toFixed(2)));
    const quote_payment_status = pending_payment_amount <= 0 ? 1 : 0;

    await pool.query(
      "UPDATE quote_payment SET part_payment_amount = ?, pending_payment_amount = ?, status = ? WHERE quote_id = ?",
      [confirmed, pending_payment_amount, quote_payment_status, quote_id]
    );

    if (pending_payment_amount <= 0) {
      sendInvoiceFullPaymentReceipt(quote_id).catch(() => { });
    } else {
      sendPaymentConfirmation(quote_id).catch(() => { });
    }
    return res.status(200).json({
      success: true,
      status_code: 1,
      message: "Payment has been marked as received.",
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/schedule_installation
// Body: { quote_id, installation_date, installer_ids, customer_email, quote_no }
export const schedule_installation = async (req, res) => {
  try {
    const { quote_id, installation_date, installer_ids } = req.body;

    // ── Detect new schedule vs reschedule ────────────────────────────────────
    // Fetch the current installation_date BEFORE updating
    const [[existing]] = await pool.query(
      "SELECT installation_date FROM quote_tbl WHERE quote_id = ?",
      [quote_id]
    );
    const isRescheduled = !!(existing?.installation_date);
    // ────────────────────────────────────────────────────────────────────────

    let installerIdsJson = null;
    if (Array.isArray(installer_ids) && installer_ids.length > 0) {
      installerIdsJson = JSON.stringify(installer_ids);
    }

    const [result] = await pool.query(
      "UPDATE quote_tbl SET installation_date = ?, installer_id = ? WHERE quote_id = ?",
      [installation_date, installerIdsJson, quote_id]
    );

    if (result.affectedRows > 0) {
      // Send appropriate email to customer based on new schedule or reschedule
      sendInstallationScheduled(quote_id, isRescheduled).catch(() => { });
      if (Array.isArray(installer_ids) && installer_ids.length > 0) {
        // Send appropriate email to installers based on new assignment or reassignment
        installer_ids.forEach((id) => {
          sendInstallerAssignedEmail(quote_id, isRescheduled, id).catch(() => { });
        });
      }
      return res.status(200).json({
        success: true,
        status_code: "1",
        message: isRescheduled
          ? "Installation rescheduled successfully."
          : "Installation scheduled successfully.",
      });
    } else {
      return res.status(200).json({ success: false, status_code: "0", message: "Failed to schedule installation." });
    }
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};


// GET /quote/installs2
export const installs2 = async (req, res) => {
  try {
    const paymentDetailsQuery = `
      SELECT quote_payment.*,
        online_payment_details.etransfer_image,
        online_payment_details.payment_method,
        online_payment_details.status as payment_status
      FROM quote_payment
      LEFT JOIN online_payment_details ON online_payment_details.payment_id = quote_payment.payment_id
      WHERE quote_payment.quote_id = ?
    `;

    // Upcoming installations (future dates)
    const [upcoming] = await pool.query(`
      SELECT quote_tbl.*,
        CONCAT(user_tbl.fname,' ',user_tbl.lname) as salesman,
        (SELECT GROUP_CONCAT(CONCAT(fname, ' ', lname) SEPARATOR ', ') FROM user_tbl WHERE JSON_CONTAINS(quote_tbl.installer_id, JSON_QUOTE(CAST(user_tbl.user_id AS CHAR)))) as installer_name,
        COALESCE(SUM(annotation_image_tbl.total_numerical_box), 0) as total_numerical_box,
        MAX(annotation_image_tbl.color) as color,
        install_process_tbl.status as install_status
      FROM quote_tbl
      JOIN user_tbl ON user_tbl.user_id = quote_tbl.user_id
      LEFT JOIN annotation_image_tbl ON annotation_image_tbl.quote_id = quote_tbl.quote_id
      LEFT JOIN install_process_tbl ON install_process_tbl.quote_id = quote_tbl.quote_id
      WHERE quote_tbl.status = 3
        AND quote_tbl.installation_date IS NOT NULL
        AND quote_tbl.installation_date != ''
        AND quote_tbl.installation_date >= ?
      GROUP BY quote_tbl.quote_id
      ORDER BY quote_tbl.installation_date ASC
    `, [today()]);

    for (const quote of upcoming) {
      const [payments] = await pool.query(paymentDetailsQuery, [quote.quote_id]);
      quote.payment_details = payments;
    }

    // In-progress installations (any active install process not completed)
    const [in_progress] = await pool.query(`
      SELECT quote_tbl.*,
        CONCAT(user_tbl.fname,' ',user_tbl.lname) as salesman,
        CONCAT(installer_tbl.fname,' ',installer_tbl.lname) as installer_name,
        COALESCE(SUM(annotation_image_tbl.total_numerical_box), 0) as total_numerical_box,
        MAX(annotation_image_tbl.color) as color,
        install_process_tbl.status as install_status
      FROM quote_tbl
      JOIN user_tbl ON user_tbl.user_id = quote_tbl.user_id
      LEFT JOIN user_tbl AS installer_tbl ON installer_tbl.user_id = quote_tbl.installer_id
      LEFT JOIN annotation_image_tbl ON annotation_image_tbl.quote_id = quote_tbl.quote_id
      LEFT JOIN install_process_tbl ON install_process_tbl.quote_id = quote_tbl.quote_id
      WHERE quote_tbl.status = 3
        AND quote_tbl.installation_date IS NOT NULL
        AND quote_tbl.installation_date != ''
        AND quote_tbl.installation_date > ?
        AND (install_process_tbl.status IS NULL OR install_process_tbl.status != 'completed')
      GROUP BY quote_tbl.quote_id
      ORDER BY quote_tbl.installation_date ASC
    `, ['2026-09-13']);

    for (const quote of in_progress) {
      const [payments] = await pool.query(paymentDetailsQuery, [quote.quote_id]);
      quote.payment_details = payments;
    }

    // Past installations where invoice NOT sent
    const [past_pending_invoice] = await pool.query(`
      SELECT quote_tbl.*,
        CONCAT(user_tbl.fname,' ',user_tbl.lname) as salesman,
        (SELECT GROUP_CONCAT(CONCAT(fname, ' ', lname) SEPARATOR ', ') FROM user_tbl WHERE JSON_CONTAINS(quote_tbl.installer_id, JSON_QUOTE(CAST(user_tbl.user_id AS CHAR)))) as installer_name,
        COALESCE(SUM(annotation_image_tbl.total_numerical_box), 0) as total_numerical_box,
        MAX(annotation_image_tbl.color) as color,
        install_process_tbl.status as install_status
      FROM quote_tbl
      JOIN user_tbl ON user_tbl.user_id = quote_tbl.user_id
      LEFT JOIN annotation_image_tbl ON annotation_image_tbl.quote_id = quote_tbl.quote_id
      LEFT JOIN install_process_tbl ON install_process_tbl.quote_id = quote_tbl.quote_id
      WHERE quote_tbl.status = 3
        AND quote_tbl.installation_date IS NOT NULL
        AND quote_tbl.installation_date != ''
        AND quote_tbl.installation_date < ?
        AND (quote_tbl.invoice_date IS NULL OR quote_tbl.invoice_date = '')
      GROUP BY quote_tbl.quote_id
      ORDER BY quote_tbl.installation_date DESC
    `, [today()]);

    for (const quote of past_pending_invoice) {
      const [payments] = await pool.query(paymentDetailsQuery, [quote.quote_id]);
      quote.payment_details = payments;
    }

    // Non-scheduled jobs (confirmed but no installation date)
    const [non_scheduled] = await pool.query(`
      SELECT quote_tbl.*,
        CONCAT(user_tbl.fname,' ',user_tbl.lname) as salesman,
        COALESCE(SUM(annotation_image_tbl.total_numerical_box), 0) as total_numerical_box,
        MAX(annotation_image_tbl.color) as color,
        install_process_tbl.status as install_status
      FROM quote_tbl
      JOIN user_tbl ON user_tbl.user_id = quote_tbl.user_id
      LEFT JOIN annotation_image_tbl ON annotation_image_tbl.quote_id = quote_tbl.quote_id
      LEFT JOIN quote_payment ON quote_payment.quote_id = quote_tbl.quote_id
      LEFT JOIN online_payment_details ON online_payment_details.payment_id = quote_payment.payment_id
      LEFT JOIN install_process_tbl ON install_process_tbl.quote_id = quote_tbl.quote_id
      WHERE quote_tbl.status = 3
        AND online_payment_details.status = 1
        AND (quote_tbl.installation_date IS NULL OR quote_tbl.installation_date = '')
      GROUP BY quote_tbl.quote_id
      ORDER BY quote_tbl.created_at DESC
    `);

    for (const quote of non_scheduled) {
      const [payments] = await pool.query(paymentDetailsQuery, [quote.quote_id]);
      quote.payment_details = payments;
    }

    return res.status(200).json({
      success: true,
      data: {
        upcoming_installations: upcoming,
        past_installations_pending_invoice: past_pending_invoice,
        non_scheduled_jobs: non_scheduled,
        in_progress_installations: in_progress,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// GET /quote/calendar_installs
export const calendar_installs = async (req, res) => {
  try {
    const { user_id, role } = req.query;

    const paymentDetailsQuery = `
      SELECT quote_payment.*,
        online_payment_details.etransfer_image,
        online_payment_details.payment_method,
        online_payment_details.status as payment_status
      FROM quote_payment
      LEFT JOIN online_payment_details ON online_payment_details.payment_id = quote_payment.payment_id
      WHERE quote_payment.quote_id = ?
    `;

    let filterQuery = "";
    let queryParams = ['2026-09-13'];

    // Only filter by installer_id for Installer role (2). Admin (1) and Sales (4) see all installations
    if (role && Number(role) === 2 && user_id) {
      filterQuery = " AND JSON_CONTAINS(quote_tbl.installer_id, JSON_QUOTE(CAST(? AS CHAR))) ";
      queryParams.push(user_id);
    }

    const [upcoming] = await pool.query(`
      SELECT quote_tbl.*,
        CONCAT(user_tbl.fname,' ',user_tbl.lname) as salesman,
        (SELECT GROUP_CONCAT(CONCAT(fname, ' ', lname) SEPARATOR ', ') FROM user_tbl WHERE JSON_CONTAINS(quote_tbl.installer_id, JSON_QUOTE(CAST(user_tbl.user_id AS CHAR)))) as installer_name,
        COALESCE(SUM(annotation_image_tbl.total_numerical_box), 0) as total_numerical_box,
        GROUP_CONCAT(DISTINCT annotation_image_tbl.color ORDER BY annotation_image_tbl.color SEPARATOR ', ') as colors,
        install_process_tbl.status as install_status
      FROM quote_tbl
      JOIN user_tbl ON user_tbl.user_id = quote_tbl.user_id
      LEFT JOIN annotation_image_tbl ON annotation_image_tbl.quote_id = quote_tbl.quote_id
      LEFT JOIN install_process_tbl ON install_process_tbl.quote_id = quote_tbl.quote_id
      WHERE quote_tbl.status = 3
        AND quote_tbl.installation_date IS NOT NULL
        AND quote_tbl.installation_date != ''
        AND quote_tbl.installation_date > ?
        AND (install_process_tbl.status IS NULL OR install_process_tbl.status != 'completed')
        ${filterQuery}
      GROUP BY quote_tbl.quote_id
      ORDER BY quote_tbl.installation_date ASC
    `, queryParams);

    for (const quote of upcoming) {
      const [payments] = await pool.query(paymentDetailsQuery, [quote.quote_id]);
      quote.payment_details = payments;
    }

    return res.status(200).json({
      success: true,
      data: {
        upcoming_installations: upcoming,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/saveQuoteSanction
// Body: { quote_id, sanction_reason, sanction_notes? }
const SANCTION_REASONS = { 1: "Cost", 2: "Complexity", 3: "Better price from competitor", 4: "Other" };

export const saveQuoteSanction = async (req, res) => {
  try {
    const { quote_id, sanction_reason, sanction_notes } = req.body;

    if (!quote_id) {
      return res.status(400).json({ success: false, message: "quote_id is required." });
    }

    const reason = parseInt(sanction_reason);
    if (!SANCTION_REASONS[reason]) {
      return res.status(400).json({
        success: false,
        message: `Invalid sanction_reason. Allowed values: ${Object.entries(SANCTION_REASONS).map(([k, v]) => `${k} (${v})`).join(", ")}.`,
      });
    }

    if (reason === 4 && (!sanction_notes || !sanction_notes.toString().trim())) {
      return res.status(400).json({ success: false, message: "sanction_notes is required when reason is 'Other'." });
    }

    const data = {
      sanction_reason: reason,
      sanction_notes: reason === 4 ? sanction_notes.toString().trim() : null,
    };

    const [result] = await pool.query(
      "UPDATE quote_tbl SET ? WHERE quote_id = ?",
      [data, quote_id]
    );

    if (result.affectedRows > 0) {
      return res.status(200).json({ success: true, status_code: "1", message: "Quote sanction saved successfully." });
    } else {
      return res.status(404).json({ success: false, message: "Quote not found." });
    }
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/saveFollowupDate
// Body: { quote_id, followup_date }
export const saveFollowupDate = async (req, res) => {
  try {
    const { quote_id, followup_date } = req.body;

    if (!quote_id) {
      return res.status(400).json({ success: false, message: "quote_id is required." });
    }
    if (!followup_date) {
      return res.status(400).json({ success: false, message: "followup_date is required." });
    }

    const [result] = await pool.query(
      "UPDATE quote_tbl SET followup_date = ? WHERE quote_id = ?",
      [followup_date, quote_id]
    );

    if (result.affectedRows > 0) {
      sendFollowupScheduledEmail(quote_id, followup_date).catch(() => { });
      return res.status(200).json({ success: true, status_code: "1", message: "Follow-up date saved successfully." });
    } else {
      return res.status(404).json({ success: false, message: "Quote not found." });
    }
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// GET /quote/installs?user_id=X&role=Y
export const installs = async (req, res) => {
  try {
    const [upcoming] = await pool.query(`
      SELECT quote_tbl.*,
        CONCAT(user_tbl.fname,' ',user_tbl.lname) as salesman,
        (SELECT GROUP_CONCAT(CONCAT(fname, ' ', lname) SEPARATOR ', ') FROM user_tbl WHERE JSON_CONTAINS(quote_tbl.installer_id, JSON_QUOTE(CAST(user_tbl.user_id AS CHAR)))) as installer_name,
        COALESCE(SUM(annotation_image_tbl.total_numerical_box), 0) as total_numerical_box
      FROM quote_tbl
      JOIN user_tbl ON user_tbl.user_id = quote_tbl.user_id
      LEFT JOIN annotation_image_tbl ON annotation_image_tbl.quote_id = quote_tbl.quote_id
      WHERE quote_tbl.status = 3
        AND quote_tbl.installation_date IS NOT NULL
        AND quote_tbl.installation_date != ''
        AND quote_tbl.installation_date >= ?
      GROUP BY quote_tbl.quote_id
      ORDER BY quote_tbl.installation_date ASC
    `, [today()]);

    const [non_scheduled] = await pool.query(`
      SELECT quote_tbl.*,
        CONCAT(user_tbl.fname,' ',user_tbl.lname) as salesman,
        COALESCE(SUM(annotation_image_tbl.total_numerical_box), 0) as total_numerical_box
      FROM quote_tbl
      JOIN user_tbl ON user_tbl.user_id = quote_tbl.user_id
      LEFT JOIN annotation_image_tbl ON annotation_image_tbl.quote_id = quote_tbl.quote_id
      LEFT JOIN quote_payment ON quote_payment.quote_id = quote_tbl.quote_id
      LEFT JOIN online_payment_details ON online_payment_details.payment_id = quote_payment.payment_id
      WHERE quote_tbl.status = 3
        AND online_payment_details.status = 1
        AND (quote_tbl.installation_date IS NULL OR quote_tbl.installation_date = '')
      GROUP BY quote_tbl.quote_id
      ORDER BY quote_tbl.created_at DESC
    `);

    return res.status(200).json({
      success: true,
      data: { upcoming_installations: upcoming, non_scheduled_jobs: non_scheduled },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/set_warranty_params
// Body: { quote_id, product_years, labour_years, warranty_version }
export const set_warranty_params = async (req, res) => {
  try {
    const { quote_id, product_years = 5, labour_years = 4, warranty_version } = req.body;

    if (!quote_id) {
      return res.status(400).json({ success: false, message: "quote_id is required." });
    }

    // Fetch installation_date
    const [[quote]] = await pool.query(
      "SELECT installation_date FROM quote_tbl WHERE quote_id = ?",
      [quote_id]
    );
    if (!quote) {
      return res.status(404).json({ success: false, message: "Quote not found." });
    }
    if (!quote.installation_date) {
      return res.status(400).json({ success: false, message: "Installation date is not set. Cannot calculate warranty dates." });
    }

    // Calculate dates
    const startDate = new Date(quote.installation_date);
    const start_date = startDate.toISOString().slice(0, 10);

    const productEnd = new Date(startDate);
    productEnd.setFullYear(productEnd.getFullYear() + Number(product_years));
    const product_end_date = productEnd.toISOString().slice(0, 10);

    const labourEnd = new Date(startDate);
    labourEnd.setFullYear(labourEnd.getFullYear() + Number(labour_years));
    const labour_end_date = labourEnd.toISOString().slice(0, 10);

    const warranty_data = {
      product_years: Number(product_years),
      labour_years: Number(labour_years),
      start_date,
      product_end_date,
      labour_end_date,
    };

    // Build update fields — always save warranty_data, optionally update warranty_version
    const updateFields = { warranty_data: JSON.stringify(warranty_data) };
    if (warranty_version === "new" || warranty_version === "old") {
      updateFields.warranty_version = warranty_version;
    }

    await pool.query(
      "UPDATE quote_tbl SET ? WHERE quote_id = ?",
      [updateFields, quote_id]
    );

    return res.status(200).json({
      success: true,
      status_code: "1",
      message: "Warranty parameters saved successfully.",
      warranty_data,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /quote/send_warranty_email
// Body: { quote_id }
export const send_warranty_email = async (req, res) => {
  try {
    const { quote_id } = req.body;

    if (!quote_id) {
      return res.status(400).json({ success: false, message: "quote_id is required." });
    }

    // Validate warranty_data exists
    const [[quote]] = await pool.query(
      "SELECT warranty_data FROM quote_tbl WHERE quote_id = ?",
      [quote_id]
    );
    if (!quote) {
      return res.status(404).json({ success: false, message: "Quote not found." });
    }
    if (!quote.warranty_data) {
      return res.status(400).json({ success: false, message: "Warranty parameters must be set before sending the email." });
    }

    sendReviewAndWarrantyEmail(quote_id).catch(() => { });

    return res.status(200).json({
      success: true,
      status_code: "1",
      message: "Warranty & Review email sent successfully.",
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
