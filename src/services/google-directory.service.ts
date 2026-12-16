import { readFile } from 'node:fs/promises';
import { importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';

import { loadEnv } from '../config/env.js';
import { isSchoolEmail } from '../config/social.js';
import type { GoogleGroup } from '../models/google-group.model.js';

const credentials = z.object({ client_email: z.email(), private_key: z.string().min(1) });
const tokenResponse = z.object({ access_token: z.string().min(1) });
const pageSchema = z.object({
  kind: z.literal('admin#directory#members'),
  members: z
    .array(
      z.object({
        email: z.email(),
        type: z.string(),
        status: z.string().optional(),
      }),
    )
    .optional(),
  nextPageToken: z.string().min(1).optional(),
});

async function directoryToken() {
  const { GOOGLE_APPLICATION_CREDENTIALS: file, GOOGLE_DIRECTORY_ADMIN_EMAIL: subject } = loadEnv();
  if (!file || !subject) throw new Error('Directory configuration missing');
  const key = credentials.parse(JSON.parse(await readFile(file, 'utf8')));
  const endpoint = 'https://oauth2.googleapis.com/token';
  const assertion = await new SignJWT({
    scope: 'https://www.googleapis.com/auth/admin.directory.group.member.readonly',
  })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(key.client_email)
    .setSubject(subject)
    .setAudience(endpoint)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(await importPKCS8(key.private_key, 'RS256'));
  const response = await fetch(endpoint, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('Directory authentication failed');
  return tokenResponse.parse(await response.json()).access_token;
}

export async function readDirectory(groups: GoogleGroup[]) {
  const token = await directoryToken();
  let skippedNestedGroups = 0;
  const memberships = new Map<string, GoogleGroup[]>();
  for (const group of groups) {
    const url = new URL(
      `https://admin.googleapis.com/admin/directory/v1/groups/${encodeURIComponent(group.groupEmail)}/members`,
    );
    url.searchParams.set('maxResults', '200');
    const tokens = new Set<string>();
    const emails = new Set<string>();
    for (;;) {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error('Directory lookup failed');
      const page = pageSchema.parse(await response.json());
      for (const member of page.members ?? []) {
        if (member.type === 'GROUP') skippedNestedGroups++;
        if (member.type !== 'USER' || (member.status && member.status !== 'ACTIVE')) continue;
        const email = member.email.toLowerCase();
        if (isSchoolEmail(email)) emails.add(email);
      }
      if (!page.nextPageToken) break;
      if (tokens.has(page.nextPageToken)) throw new Error('Repeated Directory page');
      tokens.add(page.nextPageToken);
      url.searchParams.set('pageToken', page.nextPageToken);
    }
    for (const email of emails) {
      memberships.set(email, [...(memberships.get(email) ?? []), group]);
    }
  }
  return { memberships, skippedNestedGroups };
}
