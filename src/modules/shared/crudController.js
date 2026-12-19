import mongoose from "mongoose";
import { coreAudit } from "../core/services/coreAudit.js";
import { buildPage, parsePagination } from "../core/utils/pagination.js";
import { contains, pick } from "../core/utils/helpers.js";

// ---------------------------------------------------------------------------
// Generic CRUD controller factory (Phase P2).
//
// Branch-owned entities rely on the connection-level branchScopePlugin, which
// forces `branchId` on every Mongoose query.
//
// GLOBAL entities (branchOwned:false — course catalogue, categories, certificate
// templates) have NO branchId. Going through Mongoose queries would make the
// branchScopePlugin hide them (filter `branchId = caller's branch` never matches
// a document without branchId) — they would be created but never listed, edited
// or deleted. So for these we use the native collection, which bypasses the
// query-scope hooks entirely.
// ---------------------------------------------------------------------------

const fail = (res, err, tag) => {
  if (err?.name === "CastError" || err?.name === "ValidationError") {
    return res.status(400).json({ success: false, message: "Invalid identifier or value.", code: "INVALID_INPUT" });
  }
  console.error(`[crud:${tag}]`, err);
  return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
};

const isUnavailable = (model) => Boolean(model) && model.__unavailable === true;
const unavailable = (res, label) =>
  res.status(200).json({ success: false, message: `${label} is not available on this app.`, code: "PROJECT_DB_UNAVAILABLE" });

const OID = /^[a-f\d]{24}$/i;
const castValue = (v) => (typeof v === "string" && OID.test(v) ? new mongoose.Types.ObjectId(v) : v);

export const makeCrud = ({
  model,
  label = "Record",
  searchFields = [],
  writable = [],
  sort = { createdAt: -1 },
  branchOwned = true,
  softDelete = true,
  filterFields = [],
  beforeCreate = null,
  beforeUpdate = null,
} = {}) => {
  const hasIsActive = Boolean(model.schema.path("isActive"));
  const entity = model.modelName;
  // Global (non-branch) entity on a real collection → bypass branch scoping.
  const native = !branchOwned && !isUnavailable(model);

  const badId = (res) =>
    res.status(400).json({ success: false, message: "Invalid identifier or value.", code: "INVALID_INPUT" });

  // Returns a lean object (or null) for the id.
  const findRaw = (id) => (native ? model.collection.findOne({ _id: new mongoose.Types.ObjectId(id) }) : model.findById(id).lean());
  // Returns a saveable mongoose document (or null).
  const findDoc = async (id) => {
    if (!native) return model.findById(id);
    const raw = await model.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
    return raw ? model.hydrate(raw) : null;
  };

  const list = async (req, res) => {
    try {
      const { page, limit, skip } = parsePagination(req.query);
      const filter = {};
      for (const f of filterFields) {
        if (req.query[f] !== undefined && req.query[f] !== "") filter[f] = native ? castValue(req.query[f]) : req.query[f];
      }

      if (hasIsActive && req.query.active === "true") filter.isActive = true;
      if (hasIsActive && req.query.active === "false") filter.isActive = false;

      if (req.query.q && searchFields.length) {
        const rx = contains(req.query.q);
        filter.$or = searchFields.map((f) => ({ [f]: rx }));
      }

      let items;
      let total;
      if (native) {
        [items, total] = await Promise.all([
          model.collection.find(filter).sort(sort).skip(skip).limit(limit).toArray(),
          model.collection.countDocuments(filter),
        ]);
      } else {
        [items, total] = await Promise.all([
          model.find(filter).sort(sort).skip(skip).limit(limit).lean(),
          model.countDocuments(filter),
        ]);
      }
      return res.status(200).json({ success: true, ...buildPage(items, total, page, limit) });
    } catch (err) {
      return fail(res, err, `list:${entity}`);
    }
  };

  const getOne = async (req, res) => {
    try {
      if (native && !OID.test(req.params.id)) return badId(res);
      const item = await findRaw(req.params.id);
      if (!item) return res.status(404).json({ success: false, message: `${label} not found.` });
      return res.status(200).json({ success: true, item });
    } catch (err) {
      return fail(res, err, `get:${entity}`);
    }
  };

  const create = async (req, res) => {
    try {
      if (isUnavailable(model)) return unavailable(res, label);

      let payload = pick(req.body, writable);

      if (branchOwned) {
        const branch = req.isSuperAdmin
          ? payload.branchId || req.branchId
          : req.coreUser?.branchId || req.branchId;
        if (!branch) return res.status(400).json({ success: false, message: "branchId is required.", code: "BRANCH_REQUIRED" });
        payload.branchId = branch;
      }

      if (beforeCreate) payload = (await beforeCreate(req, payload)) || payload;

      const doc = await model.create({ ...payload, createdBy: req.coreUser?.userId || null });
      await coreAudit(req, `${entity.toLowerCase()}.created`, { entityType: entity, entityId: doc._id, summary: `${label} created`, after: doc, branchId: doc.branchId });
      return res.status(201).json({ success: true, message: `${label} created.`, item: doc });
    } catch (err) {
      if (err?.code === 11000) return res.status(409).json({ success: false, message: `${label} already exists.` });
      return fail(res, err, `create:${entity}`);
    }
  };

  const update = async (req, res) => {
    try {
      if (isUnavailable(model)) return unavailable(res, label);
      if (native && !OID.test(req.params.id)) return badId(res);

      const doc = await findDoc(req.params.id);
      if (!doc) return res.status(404).json({ success: false, message: `${label} not found.` });

      const before = doc.toObject();
      let payload = pick(req.body, writable);
      if (beforeUpdate) payload = (await beforeUpdate(req, doc, payload)) || payload;

      Object.assign(doc, payload, { updatedBy: req.coreUser?.userId || null });
      await doc.save();

      await coreAudit(req, `${entity.toLowerCase()}.updated`, { entityType: entity, entityId: doc._id, summary: `${label} updated`, before, after: doc, branchId: doc.branchId });
      return res.status(200).json({ success: true, message: `${label} updated.`, item: doc });
    } catch (err) {
      if (err?.code === 11000) return res.status(409).json({ success: false, message: `${label} already exists.` });
      return fail(res, err, `update:${entity}`);
    }
  };

  const remove = async (req, res) => {
    try {
      if (isUnavailable(model)) return unavailable(res, label);
      if (native && !OID.test(req.params.id)) return badId(res);

      const doc = await findDoc(req.params.id);
      if (!doc) return res.status(404).json({ success: false, message: `${label} not found.` });

      if (softDelete && hasIsActive) {
        doc.isActive = false;
        doc.updatedBy = req.coreUser?.userId || null;
        await doc.save();
        await coreAudit(req, `${entity.toLowerCase()}.deactivated`, { entityType: entity, entityId: doc._id, summary: `${label} deactivated`, branchId: doc.branchId });
        return res.status(200).json({ success: true, message: `${label} deactivated.` });
      }

      // Permanent hard delete.
      if (native) await model.collection.deleteOne({ _id: doc._id });
      else await model.deleteOne({ _id: doc._id });
      await coreAudit(req, `${entity.toLowerCase()}.deleted`, { entityType: entity, entityId: doc._id, summary: `${label} deleted`, branchId: doc.branchId });
      return res.status(200).json({ success: true, message: `${label} deleted.` });
    } catch (err) {
      return fail(res, err, `remove:${entity}`);
    }
  };

  return { list, getOne, create, update, remove };
};

// Registers the five REST routes for one resource. `guard` maps an action to a
// permission middleware, e.g. (action) => requireCorePermission(`trainee:${action}`).
export const mountCrud = (router, base, guard, handlers) => {
  router.get(base, guard("read"), handlers.list);
  router.get(`${base}/:id`, guard("read"), handlers.getOne);
  router.post(base, guard("create"), handlers.create);
  router.put(`${base}/:id`, guard("update"), handlers.update);
  router.delete(`${base}/:id`, guard("delete"), handlers.remove);
};
