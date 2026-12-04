package com.example.dosebuddy.repository;

import com.example.dosebuddy.model.SymptomEntry;
import org.springframework.data.jpa.repository.JpaRepository;
import java.time.LocalDateTime;
import java.util.List;
import java.util.Optional;

public interface SymptomEntryRepository extends JpaRepository<SymptomEntry, Long> {
    List<SymptomEntry> findByUserIdOrderByOnsetAtDesc(Long userId);
    List<SymptomEntry> findByUserIdAndOnsetAtGreaterThanEqualAndOnsetAtLessThanOrderByOnsetAtDesc(Long userId, LocalDateTime from, LocalDateTime to);
    Optional<SymptomEntry> findByIdAndUserId(Long id, Long userId);
}
