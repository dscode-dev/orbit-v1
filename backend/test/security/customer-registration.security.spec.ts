import { CustomerType, Role } from '@prisma/client';
import { createHash } from 'node:crypto';
import * as request from 'supertest';
import { ERROR_CODES } from '../../src/shared/constants/error-codes.constants';
import { prisma } from '../integration/helpers';
import {
  authGet,
  authPatch,
  authPost,
  closeSecurityApp,
  createSecurityActor,
  createSecurityApp,
  dataOf,
  errorCode,
  registerSecurityHttpServer,
  resetSecurityState,
  type SecurityApp,
} from './security-app';

const customers = '/api/v1/customers';
const invites = `${customers}/registration-invites`;
const customer = {
  type: CustomerType.PERSON,
  name: 'Cliente de teste',
  email: 'cadastro@example.test',
  address: {
    street: 'Rua de teste',
    number: '10',
    district: 'Centro',
    city: 'Recife',
    state: 'PE',
  },
};

describe('Cadastro de cliente por convite', () => {
  let security: SecurityApp;

  beforeAll(async () => {
    security = await createSecurityApp();
    registerSecurityHttpServer(security.http);
  });

  beforeEach(resetSecurityState);
  afterAll(async () => closeSecurityApp(security.app));

  it('permite um único envio concorrente e exige aprovação para ativar o cadastro', async () => {
    const manager = await createSecurityActor(Role.MANAGER);
    const operator = await createSecurityActor(Role.OPERATOR);
    await request(security.http).post(invites).expect(401);
    await authPost(operator, invites).expect(403);
    const response = await authPost(manager, invites)
      .expect(201)
      .expect('Cache-Control', 'no-store');
    const { token, expiresAt } = dataOf<{ token: string; expiresAt: string }>(response);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);

    const invite = await prisma.customerRegistrationInvite.findFirstOrThrow();
    expect(invite.tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(invite.createdById).toBe(manager.user.id);
    await request(security.http).post(`${invites}/validate`).send({ token }).expect(200);
    await request(security.http)
      .post(`${invites}/submit`)
      .send({ token, customer: { ...customer, isActive: true } })
      .expect(400);
    const results = await Promise.all([
      request(security.http).post(`${invites}/submit`).send({ token, customer }),
      request(security.http).post(`${invites}/submit`).send({ token, customer }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 410]);
    const success = results.find((result) => result.status === 201);
    expect(success && dataOf(success)).toEqual({ submitted: true });
    expect(await prisma.customer.count()).toBe(1);
    await request(security.http).post(`${invites}/validate`).send({ token }).expect(410);

    const stored = await prisma.customer.findFirstOrThrow({ include: { addresses: true } });
    expect(stored).toMatchObject({
      pendingReview: true,
      isActive: false,
      registrationInviteId: invite.id,
      addresses: [{ city: 'Recife', isPrimary: true }],
    });
    expect(
      await prisma.customerRegistrationInvite.findUnique({ where: { id: invite.id } }),
    ).toMatchObject({ usedAt: expect.any(Date) as unknown });
    const review = await authGet(manager, `${customers}?pendingReview=true`).expect(200);
    expect(dataOf<{ items: unknown[] }>(review).items).toMatchObject([
      { id: stored.id, pendingReview: true },
    ]);
    const active = await authGet(manager, customers).expect(200);
    expect(dataOf<{ items: unknown[] }>(active).items).toEqual([]);
    await authGet(operator, `${customers}?pendingReview=true`).expect(403);
    await authGet(operator, `${customers}/${stored.id}`).expect(404);
    await authPatch(operator, `${customers}/${stored.id}/approve-registration`).expect(403);
    await authPatch(manager, `${customers}/${stored.id}/enable`).expect(409);
    await authPatch(manager, `${customers}/${stored.id}`)
      .send({ name: 'Nome conferido' })
      .expect(200);
    expect(await prisma.customer.findUnique({ where: { id: stored.id } })).toMatchObject({
      pendingReview: true,
      isActive: false,
    });

    await authPatch(manager, `${customers}/${stored.id}/approve-registration`).expect(200);
    await authPatch(manager, `${customers}/${stored.id}/approve-registration`).expect(200);
    expect(await prisma.customer.findUnique({ where: { id: stored.id } })).toMatchObject({
      name: 'Nome conferido',
      pendingReview: false,
      isActive: true,
    });
    expect(
      await prisma.auditLog.count({ where: { action: 'CUSTOMER_REGISTRATION_APPROVED' } }),
    ).toBe(1);
  });

  it('preserva o convite após um conflito e rejeita um convite expirado', async () => {
    const owner = await createSecurityActor(Role.OWNER);
    const response = await authPost(owner, invites).expect(201);
    const { token } = dataOf<{ token: string }>(response);
    const existing = await prisma.customer.create({
      data: { type: CustomerType.PERSON, name: 'Cliente existente', cpf: '12345678909' },
    });
    const conflict = await request(security.http)
      .post(`${invites}/submit`)
      .send({ token, customer: { ...customer, cpf: '123.456.789-09' } })
      .expect(409);
    expect(errorCode(conflict)).toBe(ERROR_CODES.CUSTOMER_CONFLICT);
    expect(conflict.text).not.toContain(existing.id);
    await request(security.http).post(`${invites}/validate`).send({ token }).expect(200);
    await request(security.http).post(`${invites}/submit`).send({ token, customer }).expect(201);

    const { token: expiredToken } = dataOf<{ token: string }>(
      await authPost(owner, invites).expect(201),
    );
    await prisma.customerRegistrationInvite.update({
      where: { tokenHash: createHash('sha256').update(expiredToken).digest('hex') },
      data: { expiresAt: new Date(0) },
    });
    await request(security.http)
      .post(`${invites}/validate`)
      .send({ token: expiredToken })
      .expect(410);
    await request(security.http)
      .post(`${invites}/submit`)
      .send({ token: expiredToken, customer })
      .expect(410);
    expect(await prisma.customer.count()).toBe(2);
  });
});
