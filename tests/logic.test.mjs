import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makeWorld } from "./fake-foundry.mjs";
import {
  sanitizeSegments, pickSegmentId, displayName, tCount, t, getFolder, folderTree, folderChain, folderPath,
  inheritedFrom, coveringFolderId, segmentHas, resolveSegment, countSegment, isHidden, hiddenFolderIn, isConcealed
} from "../scripts/data.js";
import { registerSettings, getSegments, updateSegments, cleanupInvalidRefs } from "../scripts/store.js";

// manager.js lê foundry.applications.api ao ser importado, então o mundo falso vem antes.
makeWorld();
const { SegmentManager } = await import("../scripts/manager.js");

const KEY = "actorsSegments";
let world;

function setup(options) {
  world = makeWorld(options);
  registerSettings({ onSegmentsChange() {}, onThemeChange() {} });
  // Inimigos > Mortos-vivos > Antigos; Aliados; uma pasta de Itens.
  world.folder("f1", "Inimigos");
  world.folder("f2", "Mortos-vivos", "f1");
  world.folder("f3", "Antigos", "f2");
  world.folder("f4", "Aliados");
  world.folder("fi", "Armas", null, "Item");
  world.actor("a1", "Zumbi", "f2");
  world.actor("a2", "Lich", "f3");
  world.actor("a3", "Bandido", "f1");
  world.actor("a4", "Clériga", "f4");
  world.actor("a5", "Mercador");
}

const seg = (id, folderIds = [], documentIds = [], name = id) => ({ id, name, folderIds, documentIds });

beforeEach(() => setup());

/* Sanitização e dados antigos */

test("valor que não é lista vira lista vazia", () => {
  for (const raw of [undefined, null, "x", 3, {}]) assert.deepEqual(sanitizeSegments(raw), []);
});

test("dados da 1.5.1 passam sem nenhuma alteração", () => {
  const raw = [seg("s1", ["f1"], ["a5"], "Inimigos"), seg("s2", [], [], "Vazio")];
  assert.deepEqual(sanitizeSegments(raw), raw);
});

test("segmento da 1.1.0 (sem folderIds) ganha lista vazia e mantém os documentos", () => {
  assert.deepEqual(sanitizeSegments([{ id: "s1", name: "Antigo", documentIds: ["a1"] }]),
    [{ id: "s1", name: "Antigo", documentIds: ["a1"], folderIds: [] }]);
});

test("IDs repetidos ou inválidos dentro das listas são removidos", () => {
  const [s] = sanitizeSegments([{ id: "s", name: "x", documentIds: ["a1", "a1", "", 7, null, "a2"], folderIds: "f1" }]);
  assert.deepEqual(s.documentIds, ["a1", "a2"]);
  assert.deepEqual(s.folderIds, []);
});

test("segmentos com o mesmo ID são mantidos com IDs distintos e estáveis", () => {
  const raw = [seg("s", ["f1"]), seg("s", ["f4"]), seg("s"), seg("s-2")];
  const first = sanitizeSegments(raw).map(s => s.id);
  assert.deepEqual(first, ["s", "s-2", "s-3", "s-2-2"]);
  assert.equal(new Set(first).size, raw.length);
  assert.deepEqual(sanitizeSegments(raw).map(s => s.id), first, "mesma leitura, mesmos IDs");
});

test("só entradas sem ID são descartadas; nome ausente ou numérico é preservado", () => {
  const out = sanitizeSegments([null, { name: "sem id" }, { id: "" }, { id: "a" }, { id: "b", name: 42 }]);
  assert.deepEqual(out.map(s => [s.id, s.name]), [["a", ""], ["b", "42"]]);
});

test("segmento sem nome aparece como Sem nome / Unnamed, sem gravar o texto traduzido", () => {
  const [s] = sanitizeSegments([{ id: "a" }]);
  assert.equal(s.name, "");
  assert.equal(displayName(s), "Sem nome");
  setup({ lang: "en" });
  assert.equal(displayName(s), "Unnamed");
});

test("nomes longos não são cortados na leitura", () => {
  const name = "x".repeat(120);
  assert.equal(sanitizeSegments([{ id: "s", name }])[0].name, name);
});

/* Seleção */

test("seleção mantém o segmento existente e cai no primeiro quando ele some", () => {
  const list = [seg("a"), seg("b")];
  assert.equal(pickSegmentId(list, "b"), "b");
  assert.equal(pickSegmentId(list, "apagado"), "a");
  assert.equal(pickSegmentId([], "a"), "");
});

/* Pastas e herança */

test("pasta de outro tipo não entra no segmento", () => {
  assert.equal(getFolder("actors", "fi"), null);
  assert.equal(getFolder("items", "fi")?.name, "Armas");
  assert.equal(getFolder("actors", "nao-existe"), null);
});

test("árvore de pastas: pai antes dos filhos, com profundidade, só do tipo pedido", () => {
  assert.deepEqual(folderTree("actors").map(({ folder, depth }) => [folder.id, depth]),
    [["f4", 0], ["f1", 0], ["f2", 1], ["f3", 2]]);
});

test("cadeia e caminho de pastas", () => {
  const f3 = world.folders.get("f3");
  assert.deepEqual(folderChain(f3), ["f3", "f2", "f1"]);
  assert.equal(folderPath(f3), "Inimigos / Mortos-vivos / Antigos");
});

test("ciclo corrompido de pastas não trava a leitura", () => {
  const a = world.folder("c1", "A");
  const b = world.folder("c2", "B", "c1");
  a.folder = b;
  assert.ok(folderChain(a).length <= 50);
});

test("subpasta herda a pasta marcada acima; a própria pasta não conta", () => {
  const s = seg("s", ["f1"]);
  assert.equal(inheritedFrom(world.folders.get("f3"), s)?.id, "f1");
  assert.equal(inheritedFrom(world.folders.get("f1"), s), null);
  assert.equal(inheritedFrom(world.folders.get("f4"), s), null);
});

test("documento entra pela pasta marcada mais próxima", () => {
  const s = seg("s", ["f1", "f2"]);
  assert.equal(coveringFolderId(world.actors.get("a2"), s), "f2");
  assert.equal(coveringFolderId(world.actors.get("a3"), s), "f1");
  assert.equal(coveringFolderId(world.actors.get("a4"), s), null);
});

test("segmentHas cobre pasta, subpasta e avulso", () => {
  const s = seg("s", ["f1"], ["a5"]);
  const has = id => segmentHas(s, world.actors.get(id));
  assert.deepEqual(["a1", "a2", "a3", "a4", "a5"].map(has), [true, true, true, false, true]);
  assert.equal(countSegment("actors", s), 4);
});

test("resolveSegment não repete documentos", () => {
  const s = seg("s", ["f1", "f2"], ["a1", "a5"]);
  const { folders, individuals } = resolveSegment("actors", s);
  const inFolders = folders.flatMap(f => f.docs.map(d => d.id));
  const inIndividuals = individuals.map(i => i.doc.id);
  assert.deepEqual(folders.map(f => [f.folder.id, f.docs.map(d => d.id)]), [["f1", ["a3"]], ["f2", ["a2"]]]);
  assert.deepEqual(inIndividuals, ["a5", "a1"], "Mercador e Zumbi, em ordem alfabética");
  assert.equal(new Set([...inFolders, ...inIndividuals]).size, inFolders.length + inIndividuals.length);
  assert.equal(individuals.find(i => i.doc.id === "a1").viaFolder.id, "f2");
});

test("segmentos diferentes não misturam conteúdo", () => {
  const a = resolveSegment("actors", seg("a", ["f4"]));
  const b = resolveSegment("actors", seg("b", ["f2"]));
  assert.deepEqual(a.folders.flatMap(f => f.docs.map(d => d.id)), ["a4"]);
  assert.deepEqual(b.folders.flatMap(f => f.docs.map(d => d.id)), ["a2", "a1"], "Lich e Zumbi, em ordem alfabética");
});

test("pasta excluída some do resultado sem erro", () => {
  const { folders } = resolveSegment("actors", seg("s", ["apagada", "f4"]));
  assert.deepEqual(folders.map(f => f.folder.id), ["f4"]);
});

/* Gravação */

test("alterações simultâneas do mesmo cliente não se sobrescrevem", async () => {
  await updateSegments("actors", list => { list.push(seg("s")); });
  await Promise.all([
    updateSegments("actors", list => { list[0].folderIds.push("f1"); }),
    updateSegments("actors", list => { list[0].folderIds.push("f4"); }),
    updateSegments("actors", list => { list[0].documentIds.push("a5"); })
  ]);
  assert.deepEqual(getSegments("actors")[0], seg("s", ["f1", "f4"], ["a5"]));
});

test("mutate retornando false não grava", async () => {
  world.store[KEY] = [seg("s")];
  const result = await updateSegments("actors", () => false);
  assert.equal(result, "unchanged");
  assert.deepEqual(world.settingsLog, []);
});

test("jogador não grava", async () => {
  setup({ isGM: false });
  const result = await updateSegments("actors", list => { list.push(seg("x")); });
  assert.equal(result, "failed");
  assert.deepEqual(world.store[KEY], []);
  assert.equal(world.notices[0][0], "warn");
});

test("erro ao preparar a alteração não grava e avisa", async () => {
  world.store[KEY] = [seg("s")];
  const result = await updateSegments("actors", () => { throw new Error("bug"); });
  assert.equal(result, "failed");
  assert.deepEqual(world.store[KEY], [seg("s")]);
  assert.equal(world.notices.at(-1)[0], "error");
});

test("falha ao salvar retorna failed e a fila continua funcionando", async () => {
  world.failNextSave();
  const failed = await updateSegments("actors", list => { list.push(seg("fantasma")); });
  assert.equal(failed, "failed");
  assert.deepEqual(getSegments("actors"), [], "nenhum segmento fantasma");
  const saved = await updateSegments("actors", list => { list.push(seg("ok")); });
  assert.equal(saved, "saved");
  assert.deepEqual(getSegments("actors").map(s => s.id), ["ok"]);
});

test("limpeza tira só referências a pastas e documentos que não existem", async () => {
  world.store[KEY] = [seg("s", ["f1", "apagada", "fi"], ["a5", "sumiu"])];
  const removed = await cleanupInvalidRefs("actors");
  assert.equal(removed, 3);
  assert.deepEqual(getSegments("actors"), [seg("s", ["f1"], ["a5"])]);
});

test("limpeza sem nada a remover não grava", async () => {
  world.store[KEY] = [seg("s", ["f1"], ["a5"])];
  assert.equal(await cleanupInvalidRefs("actors"), 0);
  assert.deepEqual(world.settingsLog, []);
});

test("limpeza só roda no Mestre ativo", async () => {
  setup({ activeGM: false });
  world.store[KEY] = [seg("s", ["apagada"])];
  assert.equal(await cleanupInvalidRefs("actors"), 0);
  assert.deepEqual(world.store[KEY], [seg("s", ["apagada"])]);
});

/* Traduções */

function flatKeys(file) {
  const keys = [];
  const walk = (node, prefix) => {
    for (const [key, value] of Object.entries(node)) {
      const full = prefix ? `${prefix}.${key}` : key;
      if (typeof value === "object") walk(value, full);
      else keys.push([full, value]);
    }
  };
  walk(JSON.parse(readFileSync(new URL(`../lang/${file}`, import.meta.url), "utf8")), "");
  return keys;
}

test("pt-BR e en têm as mesmas chaves e os mesmos campos {nome}", () => {
  const pt = Object.fromEntries(flatKeys("pt-BR.json"));
  const en = Object.fromEntries(flatKeys("en.json"));
  assert.deepEqual(Object.keys(pt).sort(), Object.keys(en).sort());
  const fields = text => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const key of Object.keys(pt)) assert.deepEqual(fields(pt[key]), fields(en[key]), key);
});

test("plural segue o idioma", () => {
  assert.equal(tCount("Manager.Count.Folders", 1), "1 pasta");
  assert.equal(tCount("Manager.Count.Folders", 3), "3 pastas");
  setup({ lang: "en" });
  assert.equal(tCount("Manager.Count.Documents", 1), "1 document");
  assert.equal(tCount("Manager.Count.Documents", 0), "0 documents");
});

test("aviso de limpeza sai no idioma do Mestre", async () => {
  setup({ lang: "en" });
  world.store[KEY] = [seg("s", ["apagada"])];
  await cleanupInvalidRefs("actors");
  assert.equal(world.notices.at(-1)[1], "Custom Segments: 1 reference(s) to deleted entries were removed from the Actors segments.");
  assert.equal(t("Type.actors.Title"), "Actor Segments");
});

/* Janela de segmentos: seleção x fila de gravação */

// Prepara A e B, segura uma gravação anterior na fila e devolve a janela com A selecionado.
async function pendingWindow() {
  await updateSegments("actors", list => { list.push(seg("A", [], ["a1"]), seg("B")); });
  const app = new SegmentManager("actors");
  app.selectedId = "A";
  const release = world.holdSaves();
  const earlier = updateSegments("actors", list => { list[0].name = "A renomeado"; });
  return { app, release, earlier };
}

const byId = id => getSegments("actors").find(s => s.id === id);

test("marcar documento e trocar de segmento antes de gravar: altera o segmento do clique", async () => {
  const { app, release, earlier } = await pendingWindow();
  const pending = app.setMembership("document", "a5", true, { isConnected: false });
  app.selectedId = "B";
  release();
  await Promise.all([earlier, pending]);
  assert.deepEqual(byId("A").documentIds, ["a1", "a5"]);
  assert.deepEqual(byId("B").documentIds, []);
});

test("marcar pasta e trocar de segmento antes de gravar: altera o segmento do clique", async () => {
  const { app, release, earlier } = await pendingWindow();
  const pending = app.setMembership("folder", "f4", true, { isConnected: false });
  app.selectedId = "B";
  release();
  await Promise.all([earlier, pending]);
  assert.deepEqual(byId("A").folderIds, ["f4"]);
  assert.deepEqual(byId("B").folderIds, []);
});

test("desmarcar e trocar de segmento antes de gravar: remove do segmento do clique", async () => {
  const { app, release, earlier } = await pendingWindow();
  const pending = app.setMembership("document", "a1", false, { isConnected: false });
  app.selectedId = "B";
  release();
  await Promise.all([earlier, pending]);
  assert.deepEqual(byId("A").documentIds, []);
});

test("botão de remover e troca de segmento antes de gravar: remove do segmento do clique", async () => {
  await updateSegments("actors", list => { list.push(seg("A", ["f1"], ["a1"]), seg("B", ["f1"], ["a1"])); });
  const app = new SegmentManager("actors");
  app.selectedId = "A";
  const release = world.holdSaves();
  const earlier = updateSegments("actors", list => { list[0].name = "A renomeado"; });
  const removeDoc = app.removeRef("documentIds", "a1");
  const removeFolder = app.removeRef("folderIds", "f1");
  app.selectedId = "B";
  release();
  await Promise.all([earlier, removeDoc, removeFolder]);
  assert.deepEqual(byId("A").documentIds, []);
  assert.deepEqual(byId("A").folderIds, []);
  assert.deepEqual(byId("B").documentIds, ["a1"]);
  assert.deepEqual(byId("B").folderIds, ["f1"]);
});

/* Pastas ocultas */

const hide = target => { target.flags = { "segmentos-personalizados": { hidden: true } }; };

test("pasta oculta esconde os documentos dela e das subpastas", () => {
  hide(world.folders.get("f2"));
  assert.equal(isConcealed(world.actors.get("a1")), true);   // dentro de Mortos-vivos
  assert.equal(isConcealed(world.actors.get("a2")), true);   // em Antigos, subpasta
  assert.equal(isConcealed(world.actors.get("a3")), false);  // em Inimigos, acima
  assert.equal(isConcealed(world.actors.get("a5")), false);  // sem pasta
  // Só o documento com a própria flag conta como oculto avulso.
  assert.equal(isHidden(world.actors.get("a1")), false);
});

test("hiddenFolderIn acha a pasta oculta mais próxima, contando a própria", () => {
  hide(world.folders.get("f1"));
  hide(world.folders.get("f3"));
  assert.equal(hiddenFolderIn(world.folders.get("f3")).id, "f3");
  assert.equal(hiddenFolderIn(world.folders.get("f2")).id, "f1");
  assert.equal(hiddenFolderIn(world.folders.get("f4")), null);
  assert.equal(hiddenFolderIn(null), null);
});

test("documento oculto por conta própria continua oculto fora de pasta", () => {
  hide(world.actors.get("a5"));
  assert.equal(isConcealed(world.actors.get("a5")), true);
});

test("ciclo corrompido de pastas não trava a busca por pasta oculta", () => {
  const a = world.folder("c1", "Ciclo A");
  const b = world.folder("c2", "Ciclo B", "c1");
  a.folder = b;
  assert.equal(hiddenFolderIn(a), null);
});

/* Exportar e importar pastas em JSON */

const {
  FILE_FORMAT, TransferError, collectFolder, buildExport, exportFileName, exportFolder, parseTransfer, planImport, importText
} = await import("../scripts/transfer.js");

// IDs no formato do Foundry (16 letras ou números), para a importação poder mantê-los.
const ID = { inimigos: "pastaInimigos001", mortos: "pastaMortos00002", antigos: "pastaAntigos0003", zumbi: "atorZumbi0000001", lich: "atorLich00000002", bandido: "atorBandido00003" };

/** Inimigos > Mortos-vivos > Antigos, com três atores, e devolve o arquivo exportado de Inimigos. */
function exportEnemies() {
  world.folder(ID.inimigos, "Inimigos", null, "Actor", {}, { color: "#aa0000", sorting: "m", sort: 200 });
  world.folder(ID.mortos, "Mortos-vivos", ID.inimigos);
  world.folder(ID.antigos, "Antigos", ID.mortos);
  world.actor(ID.zumbi, "Zumbi", ID.mortos, {}, { system: { nota: `Serve ao @UUID[Actor.${ID.lich}]{Lich}` } });
  world.actor(ID.lich, "Lich", ID.antigos, { "segmentos-personalizados": { hidden: true } });
  world.actor(ID.bandido, "Bandido", ID.inimigos);
  return JSON.stringify(buildExport("actors", world.folders.get(ID.inimigos)));
}

const errorKey = fn => {
  try { fn(); } catch (err) { assert.ok(err instanceof TransferError, String(err)); return err.key; }
  assert.fail("devia ter dado erro");
};
const lastNotice = () => world.notices.at(-1);

test("exportar: leva a pasta, as subpastas e só os documentos de dentro", () => {
  const { folders, documents } = collectFolder("actors", world.folders.get("f1"));
  assert.deepEqual(folders.map(f => f.id), ["f1", "f2", "f3"]);          // pais antes dos filhos
  assert.deepEqual(documents.map(d => d.id).sort(), ["a1", "a2", "a3"]); // Aliados e o Mercador ficam de fora
});

test("exportar: a pasta escolhida vira a raiz do arquivo, mesmo sendo uma subpasta", () => {
  const file = buildExport("actors", world.folders.get("f2"));
  assert.equal(file.format, FILE_FORMAT);
  assert.equal(file.type, "Actor");
  assert.equal(file.source.system, "dnd5e");
  assert.deepEqual(file.folders.map(f => [f._id, f.folder]), [["f2", null], ["f3", "f2"]]);
  assert.deepEqual(file.documents.map(d => [d._id, d.folder]).sort(), [["a1", "f2"], ["a2", "f3"]]);
  assert.ok(file.documents.every(d => !("ownership" in d)), "permissões não vão para o arquivo");
});

test("exportar: baixa um arquivo .json com nome sem acentos e avisa o que foi", () => {
  world.folder("fx", "Dragões & Cia.");
  assert.equal(exportFolder("actors", world.folders.get("fx")), true);
  const [download] = world.downloads;
  assert.equal(download.filename, "fvtt-Folder-dragoes-cia.json");
  assert.equal(JSON.parse(download.data).folders[0].name, "Dragões & Cia.");
  assert.deepEqual(lastNotice(), ["info", "Pasta Dragões & Cia. exportada: 1 pasta e 0 documento."]);
  assert.equal(exportFileName({ id: "abc", name: "!!!" }), "fvtt-Folder-abc.json");
});

test("exportar: jogador não exporta", () => {
  setup({ isGM: false });
  assert.equal(exportFolder("actors", world.folders.get("f1")), false);
  assert.equal(world.downloads.length, 0);
});

test("importar em outro mundo: mantém os IDs, a árvore, as cores e os documentos nas pastas certas", async () => {
  const text = exportEnemies();
  setup();   // mundo novo, sem nada do arquivo
  const result = await importText("actors", null, text);
  assert.deepEqual({ folders: result.folders, documents: result.documents, failed: result.failed }, { folders: 3, documents: 3, failed: 0 });

  const root = world.folders.get(ID.inimigos);
  assert.deepEqual([root.name, root.folder, root.color, root.sorting, root.sort], ["Inimigos", null, "#aa0000", "m", 200]);
  assert.equal(world.folders.get(ID.antigos).folder.id, ID.mortos);
  assert.equal(world.actors.get(ID.zumbi).folder.id, ID.mortos);
  assert.equal(world.actors.get(ID.lich).folder.id, ID.antigos);
  assert.equal(isHidden(world.actors.get(ID.lich)), true, "a marca de oculto vai junto");
  assert.match(world.actors.get(ID.zumbi).system.nota, new RegExp(ID.lich), "o link continua apontando para o Lich");
  assert.deepEqual(lastNotice(), ["info", "Pasta Inimigos importada: 3 pastas e 3 documentos."]);
  // Três níveis de pastas, um pedido por nível, e os documentos num pedido só.
  assert.deepEqual(world.createCalls.map(c => [c.documentName, c.count]), [["Folder", 1], ["Folder", 1], ["Folder", 1], ["Actor", 3]]);
});

test("importar no mesmo mundo: cria uma cópia com IDs novos e não mexe nos originais", async () => {
  const text = exportEnemies();
  const before = world.actors.size;
  const result = await importText("actors", null, text);
  assert.equal(result.failed, 0);
  assert.equal(world.actors.size, before + 3);
  assert.notEqual(result.rootId, ID.inimigos);

  const copies = world.actors.filter(a => a.name === "Zumbi" && a.id !== ID.zumbi && a.id !== "a1");
  assert.equal(copies.length, 1);
  const copyLich = world.actors.filter(a => a.name === "Lich" && a.id !== ID.lich && a.id !== "a2")[0];
  // O link dentro da cópia passa a apontar para a cópia do Lich, e não para o original.
  assert.match(copies[0].system.nota, new RegExp(`Actor\\.${copyLich.id}\\]`));
  assert.equal(world.actors.get(ID.zumbi).system.nota, `Serve ao @UUID[Actor.${ID.lich}]{Lich}`);
  assert.equal(copies[0].folder.name, "Mortos-vivos");
  assert.notEqual(copies[0].folder.id, ID.mortos);
});

test("importar dentro de uma pasta: a pasta do arquivo entra como subpasta", async () => {
  const text = JSON.stringify(buildExport("actors", world.folders.get("f4")));   // Aliados, um nível
  const result = await importText("actors", world.folders.get("f3"), text);      // dentro de Antigos (3º nível)
  assert.equal(world.folders.get(result.rootId).folder.id, "f3");
  assert.equal(world.actors.filter(a => a.name === "Clériga").length, 2);
});

test("importar: pasta que passaria do limite de níveis do Foundry é recusada sem criar nada", async () => {
  const text = JSON.stringify(buildExport("actors", world.folders.get("f1")));   // três níveis
  const folders = world.folders.size;
  assert.equal(await importText("actors", world.folders.get("f2"), text), null);  // sobram dois
  assert.equal(world.folders.size, folders);
  assert.equal(world.createCalls.length, 0);
  assert.deepEqual(lastNotice(), ["error", "A pasta do arquivo tem 3 nível(is) de pastas e aqui só cabe(m) 2. O Foundry aceita até 4 níveis."]);
});

test("importar: arquivos errados são recusados com o motivo", () => {
  const file = buildExport("actors", world.folders.get("f1"));
  const key = change => errorKey(() => parseTransfer(typeof change === "string" ? change : JSON.stringify(change), "actors"));
  assert.equal(key("{não é json"), "Transfer.Error.InvalidJSON");
  assert.equal(key([1, 2]), "Transfer.Error.NotFolderFile");
  assert.equal(key({ name: "Zumbi", type: "npc" }), "Transfer.Error.NotFolderFile");               // exportação de um ator só
  assert.equal(key({ ...file, folders: [] }), "Transfer.Error.NotFolderFile");
  assert.equal(key({ ...file, folders: [{ name: "sem id" }] }), "Transfer.Error.NotFolderFile");
  assert.equal(key({ ...file, folders: [...file.folders, file.folders[0]] }), "Transfer.Error.NotFolderFile");   // ID repetido
  assert.equal(key({ ...file, version: 99 }), "Transfer.Error.NewerFile");
  assert.equal(key({ ...file, type: "Item" }), "Transfer.Error.WrongType");
  assert.equal(key({ ...file, type: "Scene" }), "Transfer.Error.NotFolderFile");
  // Duas pastas, uma dentro da outra em círculo, e nenhuma raiz.
  assert.equal(key({ ...file, folders: [{ _id: "x", name: "X", folder: "y" }, { _id: "y", name: "Y", folder: "x" }] }), "Transfer.Error.NotFolderFile");
});

test("importar: pasta de Itens não entra pela aba de Atores, e o aviso diz onde importar", async () => {
  const text = JSON.stringify(buildExport("items", world.folders.get("fi")));
  assert.equal(await importText("actors", null, text), null);
  assert.deepEqual(lastNotice(), ["error", "Este arquivo é uma pasta de Itens. Importe pela aba de Itens."]);
  const result = await importText("items", null, text);
  assert.equal(world.folders.get(result.rootId).type, "Item");
});

test("importar: dados estranhos no arquivo são limpos antes de criar", () => {
  const parsed = parseTransfer(JSON.stringify({
    format: FILE_FORMAT, version: 1, type: "Actor",
    folders: [
      { _id: "raiz", name: "  ", color: "vermelho", sorting: "z", sort: "9", flags: "x", type: "Item", folder: "não existe" },
      { _id: "filha", name: "Filha", folder: "raiz" }
    ],
    documents: [
      { _id: "curto", name: "Sem pasta", folder: "outra", ownership: { default: 3 } },
      "lixo", null,
      { name: "Sem ID", folder: "filha" }
    ]
  }), "actors");
  const plan = planImport("actors", parsed, null);
  const [root] = plan.folderLevels[0];
  assert.deepEqual({ ...root, _id: null }, { _id: null, name: "Pasta importada", type: "Actor", folder: null, sorting: "a", sort: 0, color: null, description: "", flags: {} });
  assert.match(root._id, /^[a-z0-9]{16}$/);
  assert.equal(plan.folderLevels[1][0].folder, root._id);
  assert.equal(plan.documents.length, 2, "entradas que não são documentos ficam de fora");
  assert.equal(plan.documents[0].folder, root._id, "pasta desconhecida cai na pasta principal");
  assert.equal(plan.documents[1].folder, plan.folderLevels[1][0]._id);
  assert.ok(plan.documents.every(d => /^[a-z0-9]{16}$/.test(d._id) && !("ownership" in d)));
  assert.notEqual(plan.documents[0]._id, plan.documents[1]._id);
});

test("importar: um documento inválido não derruba os outros, e o aviso conta quantos ficaram de fora", async () => {
  const file = JSON.parse(exportEnemies());
  file.documents.find(d => d.name === "Lich").type = "invalido";
  setup();
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  let result;
  try { result = await importText("actors", null, JSON.stringify(file)); } finally { console.error = original; }
  assert.deepEqual({ documents: result.documents, failed: result.failed }, { documents: 2, failed: 1 });
  assert.equal(world.actors.has(ID.zumbi) && world.actors.has(ID.bandido) && !world.actors.has(ID.lich), true);
  assert.equal(errors.length, 1);
  assert.deepEqual(lastNotice(), ["warn", "Pasta Inimigos importada com falhas: 3 pastas e 2 documentos. Ficaram de fora: 1 documento. Veja o console (F12)."]);
});

test("importar: pasta grande vai em lotes de 50 documentos", async () => {
  world.folder(ID.inimigos, "Horda");
  for (let n = 0; n < 120; n++) world.actor(`atorHorda${String(n).padStart(7, "0")}`, `Goblin ${n}`, ID.inimigos);
  const text = JSON.stringify(buildExport("actors", world.folders.get(ID.inimigos)));
  setup();
  const result = await importText("actors", null, text);
  assert.equal(result.documents, 120);
  assert.deepEqual(world.createCalls.filter(c => c.documentName === "Actor").map(c => c.count), [50, 50, 20]);
});

test("importar: arquivo de outro sistema pede confirmação, e recusar não cria nada", async () => {
  const file = JSON.parse(exportEnemies());
  file.source.system = "pf2e";
  setup();
  const asked = [];
  const answer = value => (fileSystem, worldSystem) => { asked.push([fileSystem, worldSystem]); return value; };
  assert.equal(await importText("actors", null, JSON.stringify(file), { confirmSystem: answer(false) }), null);
  assert.equal(world.createCalls.length, 0);
  const result = await importText("actors", null, JSON.stringify(file), { confirmSystem: answer(true) });
  assert.equal(result.documents, 3);
  assert.deepEqual(asked, [["pf2e", "dnd5e"], ["pf2e", "dnd5e"]]);
});

test("importar: jogador não importa, e pasta de destino apagada é avisada", async () => {
  const text = exportEnemies();
  const gone = world.folders.get("f4");
  world.folders.delete("f4");
  assert.equal(await importText("actors", gone, text), null);
  assert.deepEqual(lastNotice(), ["error", "A pasta de destino não existe mais."]);
  setup({ isGM: false });
  assert.equal(await importText("actors", null, text), null);
  assert.equal(world.createCalls.length, 0);
});

test("importar em inglês: os avisos saem no idioma de quem importa", async () => {
  const text = exportEnemies();
  setup({ lang: "en" });
  await importText("actors", null, text);
  assert.deepEqual(lastNotice(), ["info", "Folder Inimigos imported: 3 folders and 3 documents."]);
});

test("menu do botão direito das pastas: exportar sempre, importar só onde cabe mais um nível", async () => {
  const { addFolderContextOptions } = await import("../scripts/sidebar.js");
  world.folder("f5", "Relíquias", "f3");   // 4º nível, o último que o Foundry aceita
  const target = id => ({ closest: () => ({ dataset: { folderId: id } }) });
  const labels = id => {
    const options = [];
    addFolderContextOptions({ documentName: "Actor" }, options);
    return options.filter(o => o.visible(target(id))).map(o => o.label);
  };
  assert.deepEqual(labels("f3"), ["Ocultar pasta da barra lateral", "Exportar pasta em JSON", "Importar pasta JSON aqui dentro"]);
  assert.deepEqual(labels("f5"), ["Ocultar pasta da barra lateral", "Exportar pasta em JSON"]);

  const others = [];
  addFolderContextOptions({ documentName: "JournalEntry" }, others);
  assert.equal(others.length, 0, "só as barras de Atores e Itens ganham as opções");
  setup({ isGM: false });
  addFolderContextOptions({ documentName: "Actor" }, others);
  assert.equal(others.length, 0, "jogador não vê as opções");
});
