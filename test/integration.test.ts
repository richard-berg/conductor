import test from "node:test";
import { scenario } from "./scenario.ts";
import { managedIncident } from "./managed-incident.ts";
test("two green heads require fresh combined CI, strict protection and exactly one write across a crash", (t) =>
  managedIncident(scenario(t)));
