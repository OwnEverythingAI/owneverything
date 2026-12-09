import { createFileRoute } from "@tanstack/react-router";
import { moduleRecordRoute } from "@owneverything/host/web";

export const Route = createFileRoute("/$module_/$recordType/$recordId")({ ...moduleRecordRoute });
