import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { PasswordService } from './password.service.js';
import { JwtService } from '@nestjs/jwt';
import { TokenService } from './token.service.js';
import type {
  ChangePasswordInput,
  LoginInput,
  RegisterInput,
} from './auth.schema.js';
import {
  EmailAlreadyRegisteredError,
  InvalidCredentialsError,
  WrongPasswordError,
} from '../common/errors/app-error.js';
import { isUniqueViolation } from '../prisma/unique-violation.js';
import type { Prisma } from '../generated/prisma/client.js';

// What a client is shown of an account, named field by field rather than all
// but the password hash: a column added to User later, its Stripe customer
// say, stays out of every answer until it is named here.
const USER_VIEW = {
  id: true,
  email: true,
  role: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

@Injectable()
export class AuthService {
  constructor(
    private readonly dbService: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly jwtService: JwtService,
    private readonly tokenService: TokenService,
  ) {}

  async signIn({ email, password }: LoginInput) {
    const user = await this.dbService.user.findUnique({
      where: { email },
      select: { ...USER_VIEW, passwordHash: true },
    });

    if (!user) {
      throw new InvalidCredentialsError();
    }

    const { passwordHash, ...view } = user;
    const verify = await this.passwordService.verify(password, passwordHash);

    if (!verify) {
      throw new InvalidCredentialsError();
    }

    const payload = { sub: user.id, email: user.email, role: user.role };

    const accessToken = await this.jwtService.signAsync(payload);
    const refreshToken = await this.tokenService.issueRefreshToken(user.id);

    return {
      user: view,
      accessToken,
      refreshToken,
    };
  }

  async register({ email, password }: RegisterInput) {
    const passwordHash = await this.passwordService.hash(password);

    try {
      const user = await this.dbService.user.create({
        data: {
          email,
          passwordHash,
        },
        select: USER_VIEW,
      });

      return user;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new EmailAlreadyRegisteredError();
      }
      throw error;
    }
  }

  /**
   * Spends a refresh token for a new session, answered as login answers: the
   * user beside the pair, so a client that reloads with only a stored refresh
   * token learns who it is signed in as without another request.
   *
   * @throws {InvalidCredentialsError} for a token that is unknown, spent or
   * revoked, or whose account no longer exists.
   */
  async refresh(rawRefreshToken: string) {
    const result = await this.tokenService.rotateRefreshToken(rawRefreshToken);

    const user = await this.dbService.user.findUnique({
      where: { id: result.userId },
      select: USER_VIEW,
    });

    if (!user) {
      throw new InvalidCredentialsError();
    }

    const payload = { sub: user.id, email: user.email, role: user.role };
    const accessToken = await this.jwtService.signAsync(payload);

    return {
      user,
      accessToken,
      refreshToken: result.refreshToken,
    };
  }

  /**
   * The account a session belongs to, read now rather than from the token: a
   * role changed since login shows here at once, while the token carries the
   * old one until it is renewed.
   *
   * @throws {InvalidCredentialsError} when the account no longer exists.
   */
  async me(userId: string) {
    const user = await this.dbService.user.findUnique({
      where: { id: userId },
      select: USER_VIEW,
    });

    if (!user) {
      throw new InvalidCredentialsError();
    }

    return user;
  }

  /**
   * Replaces the account's password once the current one is proved, and ends
   * every session it had, on every device: a password changed because it
   * leaked must not leave the leak signed in. The caller is answered with a
   * session of its own, as login answers, so the device that changed it stays
   * signed in.
   *
   * Written only if the password is still the one just checked: of two
   * changes racing from the same current password, one wins and the other is
   * told its password no longer matches, rather than both reporting success
   * and the later one silently undoing the first.
   *
   * @throws {WrongPasswordError} when `currentPassword` doesn't match, or no
   * longer does.
   * @throws {InvalidCredentialsError} when the account no longer exists.
   */
  async changePassword(
    userId: string,
    { currentPassword, newPassword }: ChangePasswordInput,
  ) {
    const account = await this.dbService.user.findUnique({
      where: { id: userId },
      select: { passwordHash: true },
    });

    if (!account) {
      throw new InvalidCredentialsError();
    }

    if (
      !(await this.passwordService.verify(
        currentPassword,
        account.passwordHash,
      ))
    ) {
      throw new WrongPasswordError();
    }

    // Hashed before the transaction: Argon2 takes tens of milliseconds, which
    // a transaction would hold a connection through.
    const passwordHash = await this.passwordService.hash(newPassword);

    const user = await this.dbService.$transaction(async (tx) => {
      const { count } = await tx.user.updateMany({
        where: { id: userId, passwordHash: account.passwordHash },
        data: { passwordHash },
      });

      if (count === 0) {
        throw new WrongPasswordError();
      }

      await this.tokenService.revokeAllForUser(userId, tx);

      return tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: USER_VIEW,
      });
    });

    const payload = { sub: user.id, email: user.email, role: user.role };

    return {
      user,
      accessToken: await this.jwtService.signAsync(payload),
      refreshToken: await this.tokenService.issueRefreshToken(user.id),
    };
  }

  async logout(userId: string) {
    await this.tokenService.revokeAllForUser(userId);
  }
}
