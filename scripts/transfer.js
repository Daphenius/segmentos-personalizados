// Exportar uma pasta de Atores ou Itens (com subpastas e documentos) para um arquivo JSON
// e importar o arquivo de volta, neste mundo ou em outro.
//
// Usa o que o Foundry já oferece: toCompendium() para os dados dos documentos (o mesmo que
// "Exportar Dados" usa), saveDataToFile() para baixar o arquivo e createDocuments() para criar.

import { MODULE_ID, TYPES, t, tCount, esc, folderTree, folderChain, getFolder } from "./data.js";

export const FILE_FORMAT = "segmentos-personalizados.folder";
export const FILE_VERSION = 1;

// Documentos criados por pedido ao servidor. Pastas grandes não viram um pedido gigante.
const DOC_BATCH = 50;
const VALID_ID = /^[a-zA-Z0-9]{16}$/;
// Um ID do Foundry solto no meio de um texto (links @UUID, referências entre documentos).
const ID_IN_TEXT = /(?<![a-zA-Z0-9])[a-zA-Z0-9]{16}(?![a-zA-Z0-9])/g;

/** Erro com a chave do texto traduzido, para o aviso sair no idioma de quem está importando. */
export class TransferError extends Error {
  constructor(key, data) {
    super(key);
    this.key = key;
    this.data = data;
  }
}

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

/** Quantos níveis de pastas o Foundry aceita. */
export function maxFolderDepth() {
  return globalThis.CONST?.FOLDER_MAX_DEPTH ?? 4;
}

/* Exportação */

/** A pasta, as subpastas (pais antes dos filhos) e os documentos dentro delas. */
export function collectFolder(type, root) {
  const inside = folder => folderChain(folder).includes(root.id);
  return {
    folders: folderTree(type).map(entry => entry.folder).filter(inside),
    documents: TYPES[type].collection().filter(doc => inside(doc.folder))
  };
}

export function buildExport(type, root) {
  const { folders, documents } = collectFolder(type, root);
  return {
    format: FILE_FORMAT,
    version: FILE_VERSION,
    type: TYPES[type].documentName,
    source: {
      module: game.modules?.get(MODULE_ID)?.version ?? null,
      core: game.version ?? null,
      system: game.system?.id ?? null,
      systemVersion: game.system?.version ?? null,
      world: game.world?.id ?? null
    },
    folders: folders.map(folder => {
      const data = folder.toObject();
      return {
        _id: folder.id,
        name: data.name,
        // A pasta exportada é a raiz do arquivo, esteja onde estiver no mundo.
        folder: folder.id === root.id ? null : folder.folder?.id ?? null,
        color: data.color ?? null,
        sorting: data.sorting,
        sort: data.sort,
        description: data.description ?? "",
        flags: data.flags ?? {}
      };
    }),
    documents: documents.map(doc => {
      // Como em "Exportar Dados": sem permissões, que só fazem sentido no mundo de origem.
      const data = doc.toCompendium(null, { clearSort: false, keepId: true });
      data._id = doc.id;
      data.folder = doc.folder?.id ?? null;
      return data;
    })
  };
}

export function exportFileName(folder) {
  const slug = String(folder.name ?? "")
    .normalize("NFD").replace(/\p{Diacritic}/gu, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `fvtt-Folder-${slug || folder.id}.json`;
}

export function exportFolder(type, folder) {
  if (!game.user.isGM || !folder) return false;
  try {
    const payload = buildExport(type, folder);
    foundry.utils.saveDataToFile(JSON.stringify(payload, null, 2), "text/json", exportFileName(folder));
    ui.notifications.info(t("Transfer.Notify.Exported", {
      name: folder.name,
      folders: tCount("Manager.Count.Folders", payload.folders.length),
      documents: tCount("Manager.Count.Documents", payload.documents.length)
    }));
    return true;
  } catch (err) {
    console.error(`${MODULE_ID} | Falha ao exportar a pasta ${folder.name}`, err);
    ui.notifications.error(t("Transfer.Error.Export", { name: folder.name }));
    return false;
  }
}

/* Importação: ler o arquivo */

/**
 * Confere o arquivo e devolve as pastas separadas por nível (o nível 0 é a pasta exportada).
 * O arquivo vem de fora, então nada nele é dado como certo.
 */
export function parseTransfer(text, type) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new TransferError("Transfer.Error.InvalidJSON");
  }
  if (!isObject(raw) || raw.format !== FILE_FORMAT || !Number.isInteger(raw.version)
    || !Array.isArray(raw.folders) || !Array.isArray(raw.documents)) {
    throw new TransferError("Transfer.Error.NotFolderFile");
  }
  if (raw.version > FILE_VERSION) throw new TransferError("Transfer.Error.NewerFile");
  if (raw.type !== TYPES[type].documentName) {
    const fileType = Object.keys(TYPES).find(key => TYPES[key].documentName === raw.type);
    if (!fileType) throw new TransferError("Transfer.Error.NotFolderFile");
    throw new TransferError("Transfer.Error.WrongType", { type: t(`Type.${fileType}.Label`) });
  }

  const byId = new Map();
  for (const folder of raw.folders) {
    if (!isObject(folder) || typeof folder._id !== "string" || !folder._id || byId.has(folder._id)) {
      throw new TransferError("Transfer.Error.NotFolderFile");
    }
    byId.set(folder._id, folder);
  }
  const parentOf = folder => (folder.folder !== folder._id && byId.has(folder.folder) ? folder.folder : null);

  const levels = [];
  let current = raw.folders.filter(folder => parentOf(folder) === null);
  let placed = 0;
  while (current.length) {
    levels.push(current);
    placed += current.length;
    const ids = new Set(current.map(folder => folder._id));
    current = raw.folders.filter(folder => ids.has(parentOf(folder)));
  }
  // Sem nenhuma pasta, ou com pastas presas num ciclo (uma dentro da outra).
  if (!placed || placed !== raw.folders.length) throw new TransferError("Transfer.Error.NotFolderFile");

  return {
    name: String(levels[0][0].name ?? ""),
    system: isObject(raw.source) && typeof raw.source.system === "string" ? raw.source.system : null,
    levels,
    parentOf,
    documents: raw.documents.filter(isObject)
  };
}

/* Importação: planejar o que criar */

function replaceIds(value, remap) {
  if (typeof value === "string") return value.replace(ID_IN_TEXT, id => remap.get(id) ?? id);
  if (Array.isArray(value)) return value.map(entry => replaceIds(entry, remap));
  if (isObject(value)) {
    const copy = {};
    for (const [key, entry] of Object.entries(value)) copy[key] = replaceIds(entry, remap);
    return copy;
  }
  return value;
}

/**
 * Monta os dados prontos para createDocuments, sem criar nada.
 *
 * IDs: quem não existe neste mundo mantém o ID do arquivo, e assim links e referências
 * continuam valendo num mundo novo. Quem já existe (importar de volta no mesmo mundo)
 * ganha ID novo, e as referências a ele dentro do que está sendo importado são trocadas
 * junto. Nada que já está no mundo é alterado.
 */
export function planImport(type, parsed, target = null) {
  const targetDepth = target ? folderChain(target).length : 0;
  const max = maxFolderDepth();
  if (targetDepth + parsed.levels.length > max) {
    throw new TransferError("Transfer.Error.TooDeep", { levels: parsed.levels.length, free: max - targetDepth, max });
  }

  const documentName = TYPES[type].documentName;
  const taken = new Set();
  const remap = new Map();
  const assignId = (oldId, exists) => {
    let id = oldId;
    if (typeof id !== "string" || !VALID_ID.test(id) || exists(id) || taken.has(id)) {
      do id = foundry.utils.randomID();
      while (exists(id) || taken.has(id));
      if (typeof oldId === "string" && VALID_ID.test(oldId)) remap.set(oldId, id);
    }
    taken.add(id);
    return id;
  };

  const folderIds = new Map();
  for (const folder of parsed.levels.flat()) folderIds.set(folder._id, assignId(folder._id, id => game.folders.has(id)));

  const collection = TYPES[type].collection();
  const documentIds = parsed.documents.map(doc => assignId(doc._id, id => collection.has(id)));

  const folderLevels = parsed.levels.map(level => level.map(folder => {
    const parent = parsed.parentOf(folder);
    const name = typeof folder.name === "string" ? folder.name.trim() : "";
    return {
      _id: folderIds.get(folder._id),
      name: name || t("Transfer.UnnamedFolder"),
      type: documentName,
      folder: parent ? folderIds.get(parent) : target?.id ?? null,
      sorting: folder.sorting === "m" ? "m" : "a",
      sort: Number.isFinite(folder.sort) ? folder.sort : 0,
      color: typeof folder.color === "string" && /^#[0-9a-f]{6}$/i.test(folder.color) ? folder.color : null,
      description: typeof folder.description === "string" ? folder.description : "",
      flags: isObject(folder.flags) ? folder.flags : {}
    };
  }));

  const rootId = folderLevels[0][0]._id;
  const documents = parsed.documents.map((doc, index) => {
    const data = remap.size ? replaceIds(doc, remap) : { ...doc };
    data._id = documentIds[index];
    // Documento apontando para uma pasta que não está no arquivo cai na pasta principal.
    data.folder = folderIds.get(doc.folder) ?? rootId;
    delete data.ownership;
    return data;
  });

  return { name: folderLevels[0][0].name, rootId, folderLevels, documents, renamedIds: remap.size };
}

/* Importação: criar */

/**
 * Cria as pastas e os documentos do arquivo. `target` é a pasta que vai receber a pasta
 * importada, ou null para a raiz da barra lateral. Devolve a contagem, ou null se nada foi feito.
 */
export async function importText(type, target, text, { confirmSystem = askSystemMismatch } = {}) {
  if (!game.user.isGM) {
    ui.notifications.warn(t("Notify.GMOnlyEdit"));
    return null;
  }
  let plan;
  try {
    if (target && !getFolder(type, target.id)) throw new TransferError("Transfer.Error.TargetMissing");
    const parsed = parseTransfer(text, type);
    const here = game.system?.id;
    if (parsed.system && here && parsed.system !== here && !(await confirmSystem(parsed.system, here))) return null;
    plan = planImport(type, parsed, target);
  } catch (err) {
    if (!(err instanceof TransferError)) console.error(`${MODULE_ID} | Falha ao ler o arquivo de pasta`, err);
    ui.notifications.error(err instanceof TransferError ? t(err.key, err.data) : t("Transfer.Error.Import"));
    return null;
  }

  const documentName = TYPES[type].documentName;
  const collection = TYPES[type].collection();
  const wantedFolders = plan.folderLevels.flat();
  ui.notifications.info(t("Transfer.Notify.Importing", { name: plan.name }));

  try {
    // Um nível por vez: a pasta de cima precisa existir antes das de dentro.
    for (const level of plan.folderLevels) await CONFIG.Folder.documentClass.createDocuments(level, { keepId: true });
  } catch (err) {
    console.error(`${MODULE_ID} | Falha ao criar as pastas de ${plan.name}`, err);
  }
  if (!wantedFolders.every(folder => game.folders.has(folder._id))) {
    ui.notifications.error(t("Transfer.Error.Folders", { name: plan.name }));
    return null;
  }

  const DocumentClass = CONFIG[documentName].documentClass;
  for (let start = 0; start < plan.documents.length; start += DOC_BATCH) {
    const batch = plan.documents.slice(start, start + DOC_BATCH);
    try {
      await DocumentClass.createDocuments(batch, { keepId: true });
    } catch (err) {
      // Um documento inválido derruba o lote inteiro; refaz um por um para não perder os outros.
      for (const data of batch) {
        if (collection.has(data._id)) continue;
        try {
          await DocumentClass.createDocuments([data], { keepId: true });
        } catch (single) {
          console.error(`${MODULE_ID} | Não foi possível importar "${data.name}"`, single);
        }
      }
    }
  }

  // Conta o que realmente está no mundo, e não o que foi pedido.
  const created = plan.documents.filter(data => collection.has(data._id)).length;
  const result = { rootId: plan.rootId, folders: wantedFolders.length, documents: created, failed: plan.documents.length - created };
  const summary = {
    name: plan.name,
    folders: tCount("Manager.Count.Folders", result.folders),
    documents: tCount("Manager.Count.Documents", result.documents)
  };
  if (result.failed) {
    ui.notifications.warn(t("Transfer.Notify.ImportedPartial", { ...summary, failed: tCount("Manager.Count.Documents", result.failed) }));
  } else {
    ui.notifications.info(t("Transfer.Notify.Imported", summary));
  }
  return result;
}

function askSystemMismatch(fileSystem, worldSystem) {
  return foundry.applications.api.DialogV2.confirm({
    window: { title: t("Transfer.Dialog.Title") },
    content: `<p>${t("Transfer.Dialog.SystemMismatch", { file: esc(fileSystem), world: esc(worldSystem) })}</p>`,
    rejectClose: false
  });
}

/** Pergunta o arquivo e importa. `target` é a pasta de destino, ou null para a raiz. */
export async function importFolder(type, target = null) {
  if (!game.user.isGM) {
    ui.notifications.warn(t("Notify.GMOnlyEdit"));
    return null;
  }
  const where = target
    ? t("Transfer.Dialog.IntoFolder", { name: esc(target.name) })
    : t("Transfer.Dialog.IntoRoot", { type: esc(t(`Type.${type}.Label`)) });
  const file = await foundry.applications.api.DialogV2.prompt({
    window: { title: t("Transfer.Dialog.Title"), icon: "fa-solid fa-file-import" },
    content: `<p>${where}</p>
      <p class="hint">${esc(t("Transfer.Dialog.Hint"))}</p>
      <div class="form-group">
        <label>${esc(t("Transfer.Dialog.File"))}</label>
        <input type="file" name="transferFile" accept=".json,application/json" required>
      </div>`,
    ok: {
      label: t("Transfer.Dialog.Import"),
      icon: "fa-solid fa-file-import",
      callback: (event, button) => button.form.elements.transferFile.files[0] ?? null
    },
    rejectClose: false
  });
  if (!file) return null;
  let text;
  try {
    text = await file.text();
  } catch (err) {
    console.error(`${MODULE_ID} | Falha ao ler o arquivo`, err);
    ui.notifications.error(t("Transfer.Error.Import"));
    return null;
  }
  return importText(type, target, text);
}
