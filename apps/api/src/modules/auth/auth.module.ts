import { Module } from '@nestjs/common'
import { AuthController } from './auth.controller'
import { AuthService } from './auth.service'
import { PasswordResetService } from './password-reset.service'
import { LoginVerificationService } from './login-verification.service'

@Module({
  controllers: [AuthController],
  providers: [AuthService, PasswordResetService, LoginVerificationService],
})
export class AuthModule {}
