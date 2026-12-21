import assert from "node:assert/strict";
import test from "node:test";
import { Request, Response } from "express";
import { handleModels } from "./models";

test("publishes claude-opus-5-5 and removes the dotted alias", () => {
  let body: any;
  handleModels({} as Request, {
    json(value: unknown) {
      body = value;
    },
  } as Response);

  assert.ok(body.data.some((model: { id: string }) => model.id === "claude-opus-5-5"));
  assert.ok(!body.data.some((model: { id: string }) => model.id === "claude-opus-5.5"));
});

test("publishes claude-sonnet-5-5", () => {
  let body: any;
  handleModels({} as Request, {
    json(value: unknown) {
      body = value;
    },
  } as Response);

  assert.ok(body.data.some((model: { id: string }) => model.id === "claude-sonnet-5-5"));
});

test("publishes claude-opus-5-6", () => {
  let body: any;
  handleModels({} as Request, {
    json(value: unknown) {
      body = value;
    },
  } as Response);

  assert.ok(body.data.some((model: { id: string }) => model.id === "claude-opus-5-6"));
});

test("publishes claude-sonnet-5-6", () => {
  let body: any;
  handleModels({} as Request, {
    json(value: unknown) {
      body = value;
    },
  } as Response);

  assert.ok(body.data.some((model: { id: string }) => model.id === "claude-sonnet-5-6"));
});

test("publishes claude-fable-5-2", () => {
  let body: any;
  handleModels({} as Request, {
    json(value: unknown) {
      body = value;
    },
  } as Response);

  assert.ok(body.data.some((model: { id: string }) => model.id === "claude-fable-5-2"));
});
