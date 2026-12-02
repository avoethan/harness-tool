/**
 * Held-out check for ticket intake: 15 invented tickets (heldout-tickets.txt) in domains, stacks and phrasings
 * the first 81 do not use (a gym, a hotel, a car park, a school), with repositories of their own. The
 * expectations were written before the first run and no rule was written for a ticket here: the runner reports
 * these apart from the 81, as a measure of how the rules do on tickets they were not shaped on.
 */
import type { Case, Exp, Files, Kind } from './corpus';

const pkg = (name: string, test: string, extra: Record<string, unknown> = {}) => JSON.stringify({ name, scripts: { test }, ...extra });

export const HELD_REPOS: Record<string, Files> = {
  // Express server, routers mounted by path
  'gym-api': {
    'package.json': pkg('gym-api', 'mocha'),
    'src/app.js': [
      "const express = require('express');",
      'const app = express();',
      "app.use('/api/classes', require('./routes/classes'));",
      "app.use('/api/members', require('./routes/members'));",
      "app.use('/api/bookings', require('./routes/bookings'));",
      "app.get('/api/passes/legacy', (req, res) => res.json(legacyPass(req.query.member)));",
      'module.exports = app;',
      '',
    ].join('\n'),
    'src/routes/classes.js': [
      "const router = require('express').Router();",
      "router.get('/', listClasses);",
      "router.get('/:id/attendees', listAttendees);",
      "router.post('/:id/book', bookClass);",
      'module.exports = router;',
      '',
    ].join('\n'),
    'src/routes/members.js': ["const router = require('express').Router();", "router.get('/:id', getMember);", 'module.exports = router;', ''].join('\n'),
    'src/routes/bookings.js': ["const router = require('express').Router();", "router.post('/', createBooking);", 'module.exports = router;', ''].join('\n'),
    'src/passes.js': 'function legacyPass(member) {\n  return { member, kind: "legacy" };\n}\nmodule.exports = { legacyPass };\n',
  },
  // React client
  'gym-app': {
    'package.json': pkg('gym-app', 'vitest run', { dependencies: { react: '18.0.0' } }),
    'src/screens/ClassScreen.tsx': 'export function ClassScreen({ id }) {\n  const load = () => fetch(`/api/classes/${id}`);\n  return <button onClick={load}>Book</button>;\n}\n',
    'src/screens/MembersScreen.tsx': 'export function MembersScreen() {\n  return <table><tr><td>Legacy pass</td></tr></table>;\n}\n',
  },
  // FastAPI server, whole paths on the decorators
  'hotel-svc': {
    'requirements.txt': 'fastapi\npytest\n',
    'app/main.py': [
      'from fastapi import FastAPI',
      'app = FastAPI()',
      '',
      '@app.get("/api/rooms")',
      'def list_rooms():',
      '    return []',
      '',
      '@app.get("/api/rooms/{room_id}")',
      'def get_room(room_id: int):',
      '    return {}',
      '',
      '@app.post("/api/stays")',
      'def create_stay():',
      '    return {}',
      '',
      '@app.patch("/api/stays/{stay_id}")',
      'def change_stay(stay_id: int):',
      '    return {}',
      '',
    ].join('\n'),
    'app/jobs/nightly.py': 'def remind_unpaid_stays():\n    pass\n',
  },
  // Vue client
  'hotel-desk': {
    'package.json': pkg('hotel-desk', 'vitest run', { dependencies: { vue: '3.4.0' } }),
    'src/router.js': "export const routes = [{ path: '/rooms', component: Rooms }, { path: '/bookings', component: Bookings }];\n",
    'src/views/Rooms.vue': "<template><div class=\"room-grid\"></div></template>\n<script setup>\nconst rooms = await fetch('/api/rooms');\n</script>\n",
    'src/views/Bookings.vue': '<template><div class="bookings"></div></template>\n',
  },
  // Go server (gin), SQL migrations
  'parking-go': {
    'go.mod': 'module example.test/parking\n\ngo 1.22\n\nrequire github.com/gin-gonic/gin v1.9.1\n',
    'main.go': [
      'package main',
      '',
      'import "github.com/gin-gonic/gin"',
      '',
      'func main() {',
      '\tr := gin.Default()',
      '\tr.GET("/api/bays", listBays)',
      '\tr.GET("/api/tickets/:id", getTicket)',
      '\tr.POST("/api/tickets/:id/pay", payTicket)',
      '\tr.Run()',
      '}',
      '',
    ].join('\n'),
    'fee.go': 'package main\n\nfunc feeFor(minutes int) float64 {\n\treturn float64(minutes) * 0.05\n}\n',
    'migrations/001_tickets.sql': 'CREATE TABLE tickets (\n  id serial primary key,\n  plate text not null,\n  entered_at timestamp not null\n);\n',
  },
  // Svelte client
  'parking-kiosk': {
    'package.json': pkg('parking-kiosk', 'vitest run', { dependencies: { svelte: '4.2.0', 'parking-rates': '1.0.0' } }),
    'src/routes/+page.svelte': '<script>\n  import { pay } from "../lib/pay";\n</script>\n<button on:click={pay}>Pay</button>\n',
    'src/lib/pay.js': "import { dailyCap } from 'parking-rates';\nexport const pay = (id) => fetch(`/api/tickets/${id}/pay`, { method: 'POST' });\nexport const cap = (day) => dailyCap(day);\n",
  },
  // a small library the kiosk imports
  'parking-rates': {
    'package.json': pkg('parking-rates', 'node --test'),
    'src/cap.js': 'export function dailyCap(day) {\n  return day === 0 || day === 6 ? 12 : 20;\n}\n',
  },
  // Rails
  'school-rails': {
    Gemfile: "source 'https://rubygems.org'\ngem 'rails'\ngem 'rspec-rails'\n",
    'config/routes.rb': "Rails.application.routes.draw do\n  get '/api/grades/export', to: 'grades#export'\n  get '/api/grades', to: 'grades#index'\nend\n",
    'app/controllers/grades_controller.rb': 'class GradesController < ApplicationController\n  def export\n  end\n\n  def index\n  end\nend\n',
  },
};

const e = (kind: Kind | Kind[], method?: string, path?: string | string[], status?: number | number[], repo?: string): Exp => ({
  kind,
  ...(method ? { method } : {}),
  ...(path ? { path } : {}),
  ...(status !== undefined ? { status } : {}),
  ...(repo ? { repo } : {}),
});
const api = (method: string, path: string | string[], status: number | number[], repo?: string): Exp => e('api', method, path, status, repo);
const ui = (repo?: string): Exp => e('ui', undefined, undefined, undefined, repo);
const unit = (repo?: string): Exp => e('unit', undefined, undefined, undefined, repo);

const GYM = ['gym-app', 'gym-api'];
const HOTEL = ['hotel-desk', 'hotel-svc'];
const PARK = ['parking-kiosk', 'parking-go'];

export const HELD_CASES: Case[] = [
  { id: 'H01', shape: 'held-out: heading "Success criteria"; a new route under a mounted router', repos: GYM, count: 3, criteria: [api('POST', '/api/classes/:id/waitlist', 201, 'gym-api'), api('POST', '/api/classes/:id/waitlist', 409, 'gym-api'), ui('gym-app')] },
  { id: 'H02', shape: 'held-out: user story; a route with no method that the code registers; "others get 403"', repos: GYM, count: 3, criteria: [api('GET', '/api/classes/:id/attendees', 200, 'gym-api'), e(['api', 'unit'], 'GET', '/api/classes/:id/attendees', 200, 'gym-api'), api('GET', '/api/classes/:id/attendees', 403, 'gym-api')] },
  { id: 'H03', shape: 'held-out: two scenarios; FastAPI server with {param} paths', repos: HOTEL, count: 2, criteria: [api('PATCH', '/api/stays/:id', 200, 'hotel-svc'), api('PATCH', '/api/stays/:id', 409, 'hotel-svc')] },
  { id: 'H04', shape: 'held-out: prose with "must"; an endpoint named in words; a screen', repos: HOTEL, count: 2, criteria: [api('GET', '/api/rooms', 200, 'hotel-svc'), ui('hotel-desk')], maxQuestions: 1 },
  { id: 'H05', shape: 'held-out: bug report with expected / actual result; Go server', repos: PARK, count: 1, criteria: [api('POST', '/api/tickets/:id/pay', 409, 'parking-go')] },
  { id: 'H06', shape: 'held-out: checkboxes: a column, a function, a response time, a non-change', repos: PARK, count: 4, criteria: [e('db', undefined, undefined, undefined, 'parking-go'), unit('parking-go'), e(['nonfunctional', 'api'], 'GET', '/api/bays', 200, 'parking-go'), e(['unit', 'untestable'])] },
  { id: 'H07', shape: 'held-out: endpoints in a table of the description; criteria in plain words', repos: GYM, count: 3, criteria: [api('POST', '/api/members/:id/freeze', [400, 409, 422], 'gym-api'), api('GET', '/api/members/:id', 200, 'gym-api'), e(['unit', 'api'], undefined, undefined, undefined, 'gym-api')] },
  { id: 'H08', shape: 'held-out: screens only: page paths, a click, a width in px', repos: HOTEL, count: 3, criteria: [ui('hotel-desk'), ui('hotel-desk'), ui('hotel-desk')] },
  { id: 'H09', shape: 'held-out: Jira wiki; one Rails repository; columns of a file', repos: ['school-rails'], count: 3, criteria: [api('GET', '/api/grades/export', 200, 'school-rails'), e(['api', 'unit'], 'GET', '/api/grades/export', 200, 'school-rails'), api('GET', '/api/grades/export', 403, 'school-rails')] },
  { id: 'H10', shape: 'held-out: a vague criterion, a rule, a status with the route at the end of the sentence', repos: GYM, count: 3, criteria: [e('untestable'), e(['unit', 'api']), api('POST', '/api/bookings', 422, 'gym-api')], maxQuestions: 1 },
  { id: 'H11', shape: 'held-out: client, server and a library; "Done when"', repos: ['parking-kiosk', 'parking-go', 'parking-rates'], count: 3, criteria: [unit('parking-rates'), ui('parking-kiosk'), api('POST', '/api/tickets/:id/pay', [200, 201], 'parking-go')] },
  { id: 'H12', shape: 'held-out: a full URL with no method; a remark after the list', repos: HOTEL, count: 2, criteria: [api('GET', '/api/rooms/:id', 200, 'hotel-svc'), api('GET', '/api/rooms/:id', 404, 'hotel-svc')] },
  { id: 'H13', shape: 'held-out: "Delete the helper" as an order; a route that answers 410; a row that goes away', repos: GYM, count: 3, criteria: [unit('gym-api'), api('GET', '/api/passes/legacy', 410, 'gym-api'), ui('gym-app')] },
  { id: 'H14', shape: 'held-out: fields as sub-bullets; a refusal without a route; a rounding rule', repos: PARK, count: 3, criteria: [api('GET', '/api/tickets/:id', 200, 'parking-go'), api('GET', '/api/tickets/:id', 401, 'parking-go'), e(['unit', 'api'], undefined, undefined, undefined, 'parking-go')] },
  { id: 'H15', shape: 'held-out: a nightly job: no route, no screen, no table', repos: HOTEL, count: 3, criteria: [unit('hotel-svc'), unit('hotel-svc'), unit('hotel-svc')] },
];
