import { IsNotEmpty, IsString, MaxLength } from "class-validator";
import { ApiProperty } from "@nestjs/swagger";

export class RegisterDeviceDto {
  @ApiProperty({ description: "Random id the app keeps on this device" })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  deviceToken: string;

  @ApiProperty({
    description: "What the device is, for example Android or Web",
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name: string;
}
