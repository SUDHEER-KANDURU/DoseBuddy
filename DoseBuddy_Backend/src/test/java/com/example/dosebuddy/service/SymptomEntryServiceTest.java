package com.example.dosebuddy.service;

import com.example.dosebuddy.dto.SymptomEntryRequest;
import com.example.dosebuddy.model.Medication;
import com.example.dosebuddy.model.SymptomEntry;
import com.example.dosebuddy.model.User;
import com.example.dosebuddy.repository.MedicationRepository;
import com.example.dosebuddy.repository.SymptomEntryRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.Optional;
import java.util.TimeZone;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

@ExtendWith(MockitoExtension.class)
class SymptomEntryServiceTest {
    @Mock SymptomEntryRepository entries;
    @Mock MedicationRepository medications;
    private SymptomEntryService service;
    private SymptomEntry entry;

    @BeforeEach
    void setUp() {
        service = new SymptomEntryService(entries, medications);
        entry = validEntry();
    }

    @Test
    void create_requiresAValidIanaTimeZone() {
        SymptomEntryRequest missing = createRequest();
        missing.setTimeZone(null);
        assertThatThrownBy(() -> service.create(1L, missing))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("time zone");

        SymptomEntryRequest invalid = createRequest();
        invalid.setTimeZone("Mars/Olympus");
        assertThatThrownBy(() -> service.create(1L, invalid))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("valid IANA");

        SymptomEntryRequest offset = createRequest();
        offset.setTimeZone("+05:30");
        assertThatThrownBy(() -> service.create(1L, offset))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("valid IANA");

        SymptomEntryRequest valid = createRequest();
        valid.setTimeZone("Asia/Kolkata");
        when(entries.save(any(SymptomEntry.class))).thenAnswer(invocation -> invocation.getArgument(0));
        SymptomEntry saved = service.create(1L, valid);
        assertThat(saved.getTimeZone()).isEqualTo("Asia/Kolkata");
        assertThat(saved.getOnsetAt()).isEqualTo(LocalDateTime.of(2026, 10, 1, 4, 30));
    }

    @Test
    void rejectedPatchDoesNotMutateOrSaveTheEntry() {
        SymptomEntryRequest invalid = new SymptomEntryRequest();
        invalid.setTimeZone("not/a-zone");

        assertThatThrownBy(() -> service.update(7L, 1L, invalid))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(entry.getTimeZone()).isEqualTo("Asia/Kolkata");
        verify(entries, never()).save(any());

        assertThatThrownBy(() -> service.update(7L, 1L, null))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Entry is required");

        assertThatThrownBy(() -> service.create(1L, null))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Entry is required");
    }

    @Test
    void everyPatchFieldUsesTheSameBoundsAsCreate() {
        SymptomEntryRequest[] invalidRequests = new SymptomEntryRequest[] {
                patch(request -> request.setSymptom("   ")),
                patch(request -> request.setSeverity(11)),
                patch(request -> request.setDurationMinutes(0)),
                patch(request -> request.setNotes("x".repeat(2001))),
                patch(request -> request.setStatus("ARCHIVED"))
        };
        for (SymptomEntryRequest request : invalidRequests) {
            assertThatThrownBy(() -> service.update(7L, 1L, request))
                    .isInstanceOf(IllegalArgumentException.class);
        }
        verifyNoInteractions(entries);
    }

    @Test
    void emptyPatchIsRejectedWithoutLookingUpOrSavingTheEntry() {
        assertThatThrownBy(() -> service.update(7L, 1L, new SymptomEntryRequest()))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("at least one field");
        verifyNoInteractions(entries);
    }

    @Test
    void resolveAndReopenUseUtcAndClearResolvedAt() {
        when(entries.findByIdAndUserId(7L, 1L)).thenReturn(Optional.of(entry));
        when(entries.save(any(SymptomEntry.class))).thenAnswer(invocation -> invocation.getArgument(0));
        TimeZone original = TimeZone.getDefault();
        try {
            TimeZone.setDefault(TimeZone.getTimeZone("Asia/Kolkata"));
            LocalDateTime before = LocalDateTime.now(ZoneOffset.UTC).minusSeconds(1);
            SymptomEntryRequest resolve = new SymptomEntryRequest();
            resolve.setStatus("RESOLVED");
            SymptomEntry resolved = service.update(7L, 1L, resolve).orElseThrow();
            LocalDateTime after = LocalDateTime.now(ZoneOffset.UTC).plusSeconds(1);
            assertThat(resolved.getStatus()).isEqualTo("RESOLVED");
            assertThat(resolved.getResolvedAt()).isBetween(before, after);

            SymptomEntryRequest reopen = new SymptomEntryRequest();
            reopen.setStatus("ONGOING");
            SymptomEntry ongoing = service.update(7L, 1L, reopen).orElseThrow();
            assertThat(ongoing.getStatus()).isEqualTo("ONGOING");
            assertThat(ongoing.getResolvedAt()).isNull();
        } finally {
            TimeZone.setDefault(original);
        }
    }

    @Test
    void medicationPatchDistinguishesOmittedFromExplicitNullAndEnforcesOwnership() {
        when(entries.findByIdAndUserId(7L, 1L)).thenReturn(Optional.of(entry));
        when(entries.save(any(SymptomEntry.class))).thenAnswer(invocation -> invocation.getArgument(0));

        SymptomEntryRequest omitted = new SymptomEntryRequest();
        omitted.setNotes("same association");
        service.update(7L, 1L, omitted);
        assertThat(entry.getMedicationId()).isEqualTo(10L);

        SymptomEntryRequest clear = new SymptomEntryRequest();
        clear.setMedicationId(null);
        service.update(7L, 1L, clear);
        assertThat(entry.getMedicationId()).isNull();

        Medication owned = medication(11L, 1L);
        when(medications.findById(11L)).thenReturn(Optional.of(owned));
        SymptomEntryRequest ownedPatch = new SymptomEntryRequest();
        ownedPatch.setMedicationId(11L);
        service.update(7L, 1L, ownedPatch);
        assertThat(entry.getMedicationId()).isEqualTo(11L);

        Medication foreign = medication(12L, 2L);
        when(medications.findById(12L)).thenReturn(Optional.of(foreign));
        SymptomEntryRequest foreignPatch = new SymptomEntryRequest();
        foreignPatch.setMedicationId(12L);
        assertThatThrownBy(() -> service.update(7L, 1L, foreignPatch))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("does not belong");
        assertThat(entry.getMedicationId()).isEqualTo(11L);
    }

    private SymptomEntryRequest createRequest() {
        SymptomEntryRequest request = new SymptomEntryRequest();
        request.setSymptom("Headache");
        request.setSeverity(5);
        request.setOnsetAt(OffsetDateTime.parse("2026-10-01T10:00:00+05:30"));
        request.setTimeZone("Asia/Kolkata");
        return request;
    }

    private SymptomEntry validEntry() {
        SymptomEntry value = new SymptomEntry();
        value.setUserId(1L);
        value.setSymptom("Headache");
        value.setSeverity(5);
        value.setOnsetAt(LocalDateTime.of(2026, 10, 1, 4, 30));
        value.setTimeZone("Asia/Kolkata");
        value.setMedicationId(10L);
        value.setStatus("ONGOING");
        return value;
    }

    private Medication medication(Long id, Long userId) {
        User user = new User();
        user.setId(userId);
        Medication medication = new Medication();
        medication.setId(id);
        medication.setUser(user);
        return medication;
    }

    private SymptomEntryRequest patch(java.util.function.Consumer<SymptomEntryRequest> change) {
        SymptomEntryRequest request = new SymptomEntryRequest();
        change.accept(request);
        return request;
    }
}
