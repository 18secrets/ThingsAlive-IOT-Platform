import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { CurrentScope } from '../auth/decorators/current-scope.decorator';
import { Requires } from '../auth/guards/capability.guard';
import { RequestScope } from '../auth/types/request-scope';
import { DOCUMENT_KINDS, DocumentKind } from './equipment-document.entity';
import { MAX_HITS, ManualService } from './manual.service';

// Class DTOs, never interfaces: an interface gives the validation pipe nothing to check.

export class DocumentUploadDto {
  @IsString() @IsNotEmpty() @MaxLength(200) title: string;
  @IsIn(DOCUMENT_KINDS) kind: DocumentKind;
  /** Checked again in the service so the refusal names the type. */
  @IsString() @IsNotEmpty() contentType: string;
}

export class PageQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
}

export class ArchivedQueryDto {
  @IsOptional() @IsIn(['true', 'false']) includeArchived?: 'true' | 'false';
}

export class ManualSearchQueryDto {
  @IsString() @IsNotEmpty() @MaxLength(500) q: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(MAX_HITS) limit?: number;
}

export class AlertReferencesQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(MAX_HITS) limit?: number;
}

/**
 * A library class's manuals (D68): Things Alive uploads them once, and every account
 * holding the class reads them on its machines. `catalog.write`, as the class's model is.
 */
@ApiTags('Equipment manuals')
@Controller('platform/catalog/equipment-classes/:slug/documents')
export class ClassDocumentController {
  constructor(private readonly manuals: ManualService) {}

  @Post('upload-url')
  @Requires('catalog.write')
  @ApiOperation({ summary: 'Start a manual for this class: a short-lived URL to PUT the PDF to, then confirm' })
  upload(@CurrentScope() scope: RequestScope, @Param('slug') slug: string, @Body() dto: DocumentUploadDto) {
    return this.manuals.issueClassUpload(scope, slug, dto);
  }

  @Post(':id/confirm')
  @HttpCode(200)
  @Requires('catalog.write')
  @ApiOperation({ summary: 'Record the uploaded PDF and queue it to be read. Idempotent' })
  confirm(@CurrentScope() scope: RequestScope, @Param('slug') slug: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.manuals.confirmClass(scope, slug, id);
  }

  @Get()
  @Requires('catalog.write')
  @ApiOperation({ summary: 'The class\'s manuals, with how far each has been read' })
  list(@CurrentScope() scope: RequestScope, @Param('slug') slug: string, @Query() q: ArchivedQueryDto) {
    return this.manuals.listClass(scope, slug, q.includeArchived === 'true');
  }

  @Get(':id/file')
  @Requires('catalog.write')
  @ApiOperation({ summary: 'A short-lived link to the PDF, opening at ?page= when given' })
  file(
    @CurrentScope() scope: RequestScope, @Param('slug') slug: string, @Param('id', ParseUUIDPipe) id: string, @Query() q: PageQueryDto,
  ) {
    return this.manuals.classFile(scope, slug, id, q.page);
  }

  @Post(':id/reindex')
  @HttpCode(200)
  @Requires('catalog.write')
  @ApiOperation({ summary: 'Read the manual again (after a failure, or once scanned pages can be read)' })
  reindex(@CurrentScope() scope: RequestScope, @Param('slug') slug: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.manuals.requeueClass(scope, slug, id);
  }

  @Post(':id/archive')
  @HttpCode(200)
  @Requires('catalog.write')
  @ApiOperation({ summary: 'Stop offering the manual. Idempotent; the stored file and passages are kept' })
  archive(@CurrentScope() scope: RequestScope, @Param('slug') slug: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.manuals.archiveClass(scope, slug, id);
  }
}

/**
 * One machine's manuals: its type's from the library, plus documents the account
 * uploads for this machine alone. Reading is `catalog.read`, as the machine's other
 * pages are; attaching is `equipment.write`.
 */
@ApiTags('Equipment manuals')
@Controller('equipment/:sourceSystem/:externalId')
export class MachineDocumentController {
  constructor(private readonly manuals: ManualService) {}

  @Get('documents')
  @Requires('catalog.read')
  @ApiOperation({ summary: 'The machine\'s manuals: its type\'s (scope "class") and its own (scope "machine")' })
  list(@CurrentScope() scope: RequestScope, @Param('sourceSystem') sourceSystem: string, @Param('externalId') externalId: string) {
    return this.manuals.listForMachine(scope, { sourceSystem, externalId });
  }

  @Get('documents/:id/file')
  @Requires('catalog.read')
  @ApiOperation({ summary: 'A short-lived link to the PDF; viewerUrl opens it at ?page=' })
  file(
    @CurrentScope() scope: RequestScope, @Param('sourceSystem') sourceSystem: string, @Param('externalId') externalId: string,
    @Param('id', ParseUUIDPipe) id: string, @Query() q: PageQueryDto,
  ) {
    return this.manuals.machineFile(scope, { sourceSystem, externalId }, id, q.page);
  }

  @Get('manual-search')
  @Requires('catalog.read')
  @ApiOperation({ summary: 'Passages from the machine\'s manuals that answer ?q=, each with its document and page' })
  search(
    @CurrentScope() scope: RequestScope, @Param('sourceSystem') sourceSystem: string, @Param('externalId') externalId: string,
    @Query() q: ManualSearchQueryDto,
  ) {
    return this.manuals.search(scope, { sourceSystem, externalId }, q.q, q.limit);
  }

  @Get('alerts/:alertId/manual-references')
  @Requires('catalog.read')
  @ApiOperation({ summary: 'The manual passages that bear on one of this machine\'s alerts, searched with the alert\'s own words' })
  references(
    @CurrentScope() scope: RequestScope, @Param('sourceSystem') sourceSystem: string, @Param('externalId') externalId: string,
    @Param('alertId', ParseUUIDPipe) alertId: string, @Query() q: AlertReferencesQueryDto,
  ) {
    return this.manuals.referencesForAlert(scope, { sourceSystem, externalId }, alertId, q.limit);
  }

  @Post('documents/upload-url')
  @Requires('equipment.write')
  @ApiOperation({ summary: 'Attach a document to this machine: a short-lived URL to PUT the PDF to, then confirm' })
  upload(
    @CurrentScope() scope: RequestScope, @Param('sourceSystem') sourceSystem: string, @Param('externalId') externalId: string,
    @Body() dto: DocumentUploadDto,
  ) {
    return this.manuals.issueMachineUpload(scope, { sourceSystem, externalId }, dto);
  }

  @Post('documents/:id/confirm')
  @HttpCode(200)
  @Requires('equipment.write')
  @ApiOperation({ summary: 'Record the uploaded PDF and queue it to be read. Idempotent' })
  confirm(
    @CurrentScope() scope: RequestScope, @Param('sourceSystem') sourceSystem: string, @Param('externalId') externalId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.manuals.confirmMachine(scope, { sourceSystem, externalId }, id);
  }

  @Post('documents/:id/reindex')
  @HttpCode(200)
  @Requires('equipment.write')
  @ApiOperation({ summary: 'Read the document again' })
  reindex(
    @CurrentScope() scope: RequestScope, @Param('sourceSystem') sourceSystem: string, @Param('externalId') externalId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.manuals.requeueMachine(scope, { sourceSystem, externalId }, id);
  }

  @Post('documents/:id/archive')
  @HttpCode(200)
  @Requires('equipment.write')
  @ApiOperation({ summary: 'Stop offering the document. Idempotent; the file and passages are kept' })
  archive(
    @CurrentScope() scope: RequestScope, @Param('sourceSystem') sourceSystem: string, @Param('externalId') externalId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.manuals.archiveMachine(scope, { sourceSystem, externalId }, id);
  }
}
