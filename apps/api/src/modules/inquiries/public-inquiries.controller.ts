import { Body, Controller, Post } from '@nestjs/common'
import { CreateInquirySchema, type CreateInquiryInput, type Inquiry } from '@app/contracts'
import { Public, RateLimit } from '../../platform/security/decorators'
import { ZodValidationPipe } from '../../platform/validation/zod.pipe'
import { InquiriesService } from './inquiries.service'

@Controller('public')
export class PublicInquiriesController {
  constructor(private readonly inquiries: InquiriesService) {}

  @Public()
  // Ten in ten minutes, per address. The global limit (300/min) is sized for a
  // site, not for a form: it would let one script fill the admin inbox with
  // hundreds of plausible-looking inquiries before anyone noticed. A real
  // visitor sends one, maybe two.
  @RateLimit({ max: 10, windowSeconds: 600 })
  @Post('inquiries')
  async create(
    @Body(new ZodValidationPipe(CreateInquirySchema)) body: CreateInquiryInput,
  ): Promise<{ inquiry: Inquiry }> {
    return { inquiry: await this.inquiries.createPublic(body) }
  }
}
