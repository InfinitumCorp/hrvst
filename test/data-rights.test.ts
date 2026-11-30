import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { ESCROW, HrvstBackend } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";

function packetFor(store: HrvstBackend, owner: string, note: string) {
  const cap = store.capture({ owner, note, placeLabel: "Corner of 4th", placeClass: "street" });
  return { cap, packet: store.refine(cap.id).packet! };
}




// TODO: Add test cases for data rights




// Example test case

test("deleting a packet wipes the words but keeps the proof", () => {
  const store = new HrvstBackend();
  const { cap, packet } = packetFor(store, "cid:field", "Cracke