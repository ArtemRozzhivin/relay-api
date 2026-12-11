import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { PasswordService } from './password.service.js';
import { JwtService } from '@nestjs/jwt';
import { TokenService } from './token.service.js';
import { LoginInput, RegisterInput } from './auth.schema.js';
import {
  EmailAlreadyRegisteredError,
  InvalidCredentialsError,
} from '../common/errors/app-error.js';
import { isUniqueViolation } from '../prisma/unique-violation.js';
import type { Prisma, User } from '../generated/prisma/client.js';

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

const viewOf = ({ id, email, role, createdAt, updatedAt }: User) => ({
  id,
  email,
  role,
  createdAt,
  updatedAt,
});

@Injectable()
export class AuthService {
  constructor(
    private readonly dbService: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly jwtService: JwtService,
    private readonly tokenService: TokenService,
  ) {}

  async signIn({ email, password }: LoginInput) {
    const user = await this.dbService.user.findUnique({ where: { email } });

    if (!user) {
      throw new InvalidCredentialsError();
    }

    const verify = await this.passwordService.verify(
      password,
      user.passwordHash,
    );

    if (!verify) {
      throw new InvalidCredentialsError();
    }

    const payload = { sub: user.id, email: user.email, role: user.role };

    const accessToken = await this.jwtService.signAsync(payload);
    const refreshToken = await this.tokenService.issueRefreshToken(user.id);

    return {
      user: viewOf(user),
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

  async refresh(rawRefreshToken: string) {
    const result = await this.tokenService.rotateRefreshToken(rawRefreshToken);

    const user = await this.dbService.user.findUnique({
      where: { id: result.userId },
      select: { id: true, email: true, role: true },
    });

    if (!user) {
      throw new InvalidCredentialsError();
    }

    const payload = { sub: user.id, email: user.email, role: user.role };
    const accessToken = await this.jwtService.signAsync(payload);

    return {
      accessToken,
      refreshToken: result.refreshToken,
    };
  }

  async logout(userId: string) {
    await this.tokenService.revokeAllForUser(userId);
  }
}
